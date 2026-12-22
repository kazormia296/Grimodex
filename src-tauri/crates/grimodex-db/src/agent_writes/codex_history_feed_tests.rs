use super::*;
use NarrativeChangeOrigin::{Redo, Undo};

const PROJECT: &str = "test-project";
const ENTRY: &str = "00000000-0000-4000-8000-000000000001";
type Replay<'a> = Option<(NarrativeChangeOrigin, &'a Value)>;

fn context(replay: Replay<'_>, canonical_payload: Value) -> RendererCanonicalWriteContext {
    let (origin, route, caller) = match replay {
        Some((origin, _)) => (origin, "history-replay", "history-controller"),
        None => (NarrativeChangeOrigin::Human, "human-direct", "human-ui"),
    };
    let lineage = |key: &str| replay.map(|(_, receipt)| receipt[key].as_str().unwrap().to_owned());
    RendererCanonicalWriteContext {
        request_id: uuid::Uuid::new_v4().to_string(),
        event_uid: uuid::Uuid::new_v4().to_string(),
        authority_session_id: None,
        origin,
        authority_route: route.to_owned(),
        caller: caller.to_owned(),
        controls: required_controls_for_route(route)
            .unwrap()
            .iter()
            .map(|control| (*control).to_owned())
            .collect(),
        provenance: None,
        writes_authority_protected_field: false,
        original_transaction_id: lineage("maintenanceTransactionId"),
        undo_journal_id: lineage("undoJournalId"),
        context_mode: None,
        icon: None,
        children_budget: None,
        notes: None,
        canonical_payload: Some(canonical_payload),
    }
}

fn test_db() -> Database {
    let db = crate::test_support::current_schema_memory().unwrap();
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO projects (id, title) VALUES (?1, 'Test')",
            [PROJECT],
        )?;
        crate::narrative_extraction::ensure_scope_registry_in_tx(conn, PROJECT, "fixture")?;
        Ok(())
    })
    .unwrap();
    db
}

fn entry(db: &Database) -> Value {
    db.with_conn(|conn| collect_codex_entry_snapshot(conn, ENTRY))
        .unwrap()
}

fn create(db: &Database, name: &str, replay: Replay<'_>) -> Value {
    create_with_summary(db, name, None, replay)
}

fn create_with_summary(
    db: &Database,
    name: &str,
    summary: Option<&str>,
    replay: Replay<'_>,
) -> Value {
    let mut context = context(
        replay,
        json!({"type": "character", "name": name, "parentId": null}),
    );
    context.icon = Some("star".to_owned());
    context.notes = Some("Restored notes".to_owned());
    let payload = serde_json::from_value(json!({
        "requestId": context.request_id, "projectId": PROJECT, "sessionId": "sess",
        "surface": "manual", "entryId": ENTRY, "typeSlug": "character", "name": name,
        "summary": summary, "authorshipSpans": [],
    }))
    .unwrap();
    renderer_codex_create_impl(db, payload, context).expect("renderer create")
}

fn rename(db: &Database, name: &str, current: &Value, replay: Replay<'_>) -> Value {
    let payload = serde_json::from_value(json!({
        "projectId": PROJECT, "sessionId": "sess", "surface": "manual", "entryId": ENTRY,
        "baseVersion": current["version"], "name": name,
    }))
    .unwrap();
    renderer_codex_update_impl(db, payload, context(replay, json!({"fields": ["name"]})))
        .unwrap_or_else(|error| panic!("renderer rename to {name}: {error:#}"))
}

fn delete(db: &Database, current: &Value, replay: Replay<'_>) -> Value {
    let row = entry(db);
    renderer_codex_delete_impl(
        db,
        AgentCodexDeletePayload {
            project_id: PROJECT.to_owned(),
            session_id: "sess".to_owned(),
            surface: Some("manual".to_owned()),
            entry_id: ENTRY.to_owned(),
            base_version: current["version"].as_i64().unwrap(),
        },
        context(replay, json!({"name": row["name"], "type": row["type"]})),
    )
    .expect("renderer delete")
}

type FeedState = (Option<i64>, Option<String>);
/// mutation_kind, before, after, changed paths, object key
type FeedRow = (String, FeedState, FeedState, String, String);

fn assert_feed(
    db: &Database,
    receipt: &Value,
    mutation: &str,
    before: Option<&Value>,
    after: Option<&Value>,
) {
    let expected = |row: Option<&Value>| {
        (
            row.map(|row| row["version"].as_i64().unwrap()),
            row.map(|row| narrative_snapshot_digest(row).unwrap()),
        )
    };
    db.with_conn(|conn| {
        let (kind, actual_before, actual_after, paths, object_key): FeedRow = conn.query_row(
            "SELECT mutation_kind, before_version, before_digest, after_version, after_digest,
                    changed_paths_json, object_key_json
               FROM narrative_change_events WHERE canonical_change_event_uid = ?1",
            [receipt["changeEventUid"].as_str().unwrap()],
            |row| {
                Ok((
                    row.get(0)?,
                    (row.get(1)?, row.get(2)?),
                    (row.get(3)?, row.get(4)?),
                    row.get(5)?,
                    row.get(6)?,
                ))
            },
        )?;
        assert_eq!(kind, mutation);
        assert_eq!(serde_json::from_str::<Value>(&paths)?, json!(["/"]));
        assert_eq!(
            serde_json::from_str::<Value>(&object_key)?,
            json!({"kind": "codex-entry", "entryId": ENTRY})
        );
        assert_eq!(actual_before, expected(before), "Feed before state");
        assert_eq!(actual_after, expected(after), "Feed after state");
        Ok(())
    })
    .unwrap();
}

#[test]
fn codex_change_feed_after_digest_matches_current_document_summary() {
    use grimodex_core::summary_document::summary_doc_from_plain;

    let db = test_db();
    let summary = "テストの概要";
    let created = create_with_summary(&db, "Initial", Some(summary), None);
    let stored = entry(&db);
    assert_eq!(
        grimodex_core::summary_document::summary_plain(stored["summary"].as_str().unwrap()),
        summary
    );
    db.with_conn(|conn| {
        conn.execute("UPDATE codex_entries SET summary=?1 WHERE id=?2", [summary, ENTRY])?;
        conn.execute("UPDATE undo_journal SET after_json=json_set(after_json,'$.summary',?1) WHERE entity_id=?2", [summary, ENTRY])?;
        Ok(())
    }).unwrap();
    let legacy = entry(&db);
    assert_eq!(legacy["summary"], summary);
    assert_feed(&db, &created, "create", None, Some(&legacy));

    let document = summary_doc_from_plain(summary);
    db.with_conn(|conn| {
        assert_eq!(
            conn.execute(
                "UPDATE codex_entries SET summary = ?1 WHERE id = ?2 AND project_id = ?3",
                rusqlite::params![document, ENTRY, PROJECT],
            )?,
            1,
        );
        Ok(())
    })
    .unwrap();
    let current = entry(&db);
    assert_eq!(current["summary"], document);
    assert_feed(&db, &created, "create", None, Some(&current));
}

#[test]
fn update_undo_then_save_and_delete() {
    let db = test_db();
    let created = create(&db, "Initial", None);
    let edited = rename(&db, "Edited", &created, None);
    let undone = rename(&db, "Initial", &edited, Some((Undo, &edited)));
    let saved = rename(&db, "Saved", &undone, None);
    delete(&db, &saved, None);
}

#[test]
fn repeated_update_replay_then_delete_restore_and_save() {
    let db = test_db();
    let created = create(&db, "Initial", None);
    let edited = rename(&db, "Edited", &created, None);
    let mut current = edited.clone();
    for _ in 0..3 {
        let undone = rename(&db, "Initial", &current, Some((Undo, &edited)));
        current = rename(&db, "Edited", &undone, Some((Redo, &edited)));
    }
    let saved = rename(&db, "Saved", &current, None);
    let deleted = delete(&db, &saved, None);
    let restored = create(&db, "Saved", Some((Undo, &deleted)));
    rename(&db, "Saved again", &restored, None);
}

#[test]
fn create_undo_redo_then_undo() {
    let db = test_db();
    let created = create(&db, "Initial", None);
    delete(&db, &created, Some((Undo, &created)));
    let redone = create(&db, "Initial", Some((Redo, &created)));
    delete(&db, &redone, Some((Undo, &created)));
}

#[test]
fn create_undo_redo_then_edit_undo_save_and_delete() {
    let db = test_db();
    let created = create(&db, "Initial", None);
    delete(&db, &created, Some((Undo, &created)));
    let redone = create(&db, "Initial", Some((Redo, &created)));
    let edited = rename(&db, "Edited", &redone, None);
    let undone = rename(&db, "Initial", &edited, Some((Undo, &edited)));
    let saved = rename(&db, "Saved", &undone, None);
    delete(&db, &saved, None);
}

#[test]
fn replay_update_feed_matches_actual_before_and_after() {
    let db = test_db();
    let created = create(&db, "Initial", None);
    assert_feed(&db, &created, "create", None, Some(&entry(&db)));
    let before_edit = entry(&db);
    let edited = rename(&db, "Edited", &created, None);
    let before_undo = entry(&db);
    assert_feed(
        &db,
        &edited,
        "update",
        Some(&before_edit),
        Some(&before_undo),
    );
    let undone = rename(&db, "Initial", &edited, Some((Undo, &edited)));
    let before_redo = entry(&db);
    assert_feed(
        &db,
        &undone,
        "update",
        Some(&before_undo),
        Some(&before_redo),
    );
    let redone = rename(&db, "Edited", &undone, Some((Redo, &edited)));
    let before_delete = entry(&db);
    assert_feed(
        &db,
        &redone,
        "update",
        Some(&before_redo),
        Some(&before_delete),
    );
    let deleted = delete(&db, &redone, None);
    assert_feed(&db, &deleted, "delete", Some(&before_delete), None);
}

#[test]
fn replay_create_feed_matches_actual_row_after_supplemental_fields() {
    let db = test_db();
    let created = create(&db, "Initial", None);
    let before_delete = entry(&db);
    let deleted = delete(&db, &created, Some((Undo, &created)));
    assert_feed(&db, &deleted, "delete", Some(&before_delete), None);
    let redone = create(&db, "Initial", Some((Redo, &created)));
    let after = entry(&db);
    assert_eq!(after["notes"], "Restored notes");
    assert_feed(&db, &redone, "restore", None, Some(&after));
}

#[test]
fn legacy_delete_undo_feed_matches_recreated_row() {
    let db = test_db();
    let created = create(&db, "Initial", None);
    let edited = rename(&db, "Edited", &created, None);
    let deleted = delete(&db, &edited, None);
    db.with_conn(|conn| {
        conn.execute(
            "UPDATE undo_journal SET before_json = json_extract(before_json, '$.entry') WHERE id = ?1",
            [deleted["undoJournalId"].as_str().unwrap()],
        )?;
        Ok(())
    })
    .unwrap();
    let restored = create(&db, "Edited", Some((Undo, &deleted)));
    assert_feed(&db, &restored, "restore", None, Some(&entry(&db)));
    rename(&db, "Saved", &restored, None);
}

/// 直す前の版でずれた項目は、通知の末尾が古いまま残る。連続の確認は緩めないので、
/// この直しの後も、普通の保存は拒まれる（行も変わらない）。
#[test]
fn a_row_that_already_drifted_from_the_feed_stays_rejected() {
    let db = test_db();
    create(&db, "Initial", None);
    db.with_conn(|conn| {
        Ok(conn.execute(
            "UPDATE codex_entries SET version = version + 2 WHERE id = ?1",
            [ENTRY],
        )?)
    })
    .unwrap();
    let drifted = entry(&db);
    let payload = serde_json::from_value(json!({
        "projectId": PROJECT, "sessionId": "sess", "surface": "manual", "entryId": ENTRY,
        "baseVersion": drifted["version"], "name": "Later",
    }))
    .unwrap();
    let error =
        renderer_codex_update_impl(&db, payload, context(None, json!({"fields": ["name"]})))
            .expect_err("a drifted entry is not silently re-synchronised");
    assert!(
        format!("{error:#}").contains("NARRATIVE_CHANGE_FEED_DISCONTINUITY"),
        "{error:#}"
    );
    assert_eq!(entry(&db), drifted);
}

/// 削除した項目の記録を使って、別の ID の項目を作り直せない（通知の対象と指紋がずれる）。
#[test]
fn create_replay_rejects_a_journal_of_another_entry() {
    const OTHER: &str = "00000000-0000-4000-8000-000000000002";
    let db = test_db();
    let created = create(&db, "Initial", None);
    delete(&db, &created, Some((Undo, &created)));
    let context = context(
        Some((Redo, &created)),
        json!({"type": "character", "name": "Other", "parentId": null}),
    );
    let payload = serde_json::from_value(json!({
        "requestId": context.request_id, "projectId": PROJECT, "sessionId": "sess",
        "surface": "manual", "entryId": OTHER, "typeSlug": "character", "name": "Other",
        "authorshipSpans": [],
    }))
    .unwrap();
    let error = renderer_codex_create_impl(&db, payload, context)
        .expect_err("the journal names a different entry");
    assert!(
        format!("{error:#}").contains("does not belong to the replayed entry"),
        "{error:#}"
    );
    let rows: i64 = db
        .with_conn(|conn| {
            Ok(conn.query_row("SELECT COUNT(*) FROM codex_entries", [], |row| row.get(0))?)
        })
        .unwrap();
    assert_eq!(rows, 0);
}
