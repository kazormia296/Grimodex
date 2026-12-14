use super::*;

fn manual(project: &str, version: i64, name: Option<&str>) -> AgentCodexUpdatePayload {
    serde_json::from_value(json!({
        "projectId": project, "sessionId": "sess", "entryId": ENTRY, "baseVersion": version,
        "surface": "manual", "name": name,
    }))
    .unwrap()
}

fn ui(db: &Database, patch: AgentCodexUpdatePayload, undo: Option<&Value>) -> Value {
    let origin = if undo.is_some() { Undo } else { Human };
    renderer_codex_update_impl(db, patch, codex_history_renderer_context(db, origin, undo)).unwrap()
}

#[test]
fn content_cannot_start_at_sql_null() {
    let (db, _) = setup_with_body();
    db.with_conn(|conn| {
        let error = conn
            .execute("UPDATE codex_entries SET content = NULL", [])
            .unwrap_err();
        assert_eq!(
            error.sqlite_error().unwrap().extended_code,
            rusqlite::ffi::SQLITE_CONSTRAINT_NOTNULL
        );
        Ok(())
    })
    .unwrap();
}

pub(super) fn incomplete_undo(notes: bool, renderer: bool) {
    let (db, project) = setup_with_body();
    let a = ui(&db, manual(&project, 1, Some("A1")), None);
    let mut patch = manual(&project, 2, (!notes).then_some("B"));
    if notes {
        assert!(codex_root_and_spans(&db, ENTRY)["notes"].is_null());
        patch.notes = Some(marked_body("初メモ"));
    } else {
        patch.content = Some(marked_body("変更"));
        let mut span = body_span();
        span["traceId"] = json!("changed");
        patch.authorship_spans = Some(serde_json::from_value(json!([span])).unwrap());
        patch.authorship_span_lanes = Some(vec![Some("content".into())]);
    }
    let b = ui(&db, patch, None);
    let written = codex_root_and_spans(&db, ENTRY);
    assert_eq!(written["authorshipSpans"].as_array().unwrap().len(), 1);
    assert_eq!(written["notes"], json!(notes.then(|| marked_body("初メモ"))));
    assert_eq!(
        written["content"],
        marked_body(if notes { "本文" } else { "変更" })
    );
    let check = |version: i64, name: &str| {
        let live = codex_root_and_spans(&db, ENTRY);
        assert_eq!(live["version"], version);
        assert_eq!(live["name"], name);
        for key in ["content", "notes", "authorshipSpans"] {
            assert_eq!(live[key], written[key]);
        }
    };
    // 初回メモの旧値は NULL なので、画面は notes キーを送らない。
    ui(&db, manual(&project, 3, (!notes).then_some("A1")), Some(&b));
    check(4, "A1");
    if renderer {
        ui(&db, manual(&project, 4, Some("A")), Some(&a));
        check(5, "A");
    } else {
        assert_conflict(&db, || replay(&db, &project, &a, "undo"));
    }
}

#[test]
fn first_notes_undo_blocks_previous_agent_undo() {
    incomplete_undo(true, false);
}

#[test]
fn incomplete_content_undo_blocks_previous_agent_undo() {
    incomplete_undo(false, false);
}

#[test]
fn renderer_can_replay_an_agent_update_but_not_authorize_an_incomplete_redo() {
    let (db, project) = setup_with_body();
    let mut edit = manual(&project, 1, Some("B"));
    edit.surface = None;
    edit.notes = Some(marked_body("メモ"));
    let b = agent_codex_update_impl(&db, edit).unwrap();
    ui(&db, manual(&project, 2, Some("A")), Some(&b));
    assert_conflict(&db, || replay(&db, &project, &b, "redo"));
}

#[test]
fn renderer_create_redo_rejects_a_stale_save_after_agent_undo() {
    let db = test_db();
    let project = insert_project(&db);
    let created = codex_history_renderer_create(&db, &project, ENTRY, Human, None).unwrap();
    let edit = ui(&db, manual(&project, 1, Some("B")), None);
    replay(&db, &project, &edit, "undo").unwrap();
    let old = codex_root_and_spans(&db, ENTRY);
    assert_eq!(old["version"], 3);
    replay(&db, &project, &created, "undo").unwrap();
    let context = codex_history_renderer_context(&db, Redo, Some(&created));
    let mut create = tracked_codex_create_payload(&project, ENTRY, "A", 0);
    create.request_id = Some(context.request_id.clone());
    create.surface = Some("manual".into());
    create.content = Some(marked_body("再作成"));
    create.authorship_spans.clear();
    let redone = renderer_codex_create_impl(&db, create, context).unwrap();
    let live = codex_root_and_spans(&db, ENTRY);
    assert_ne!(live["content"], old["content"]);
    let mut stale = manual(&project, 3, None);
    stale.content = Some(marked_body("古い保存"));
    assert_conflict(&db, || {
        renderer_codex_update_impl(&db, stale, codex_history_renderer_context(&db, Human, None))
    });
    assert_eq!(redone["version"], 1);
    assert_eq!(live["version"], 1);
    assert_eq!(codex_journal_tokens(&db, ENTRY)[0], ("create".into(), 0, 3));
}

#[test]
fn renderer_undo_does_not_authorize_an_old_rename_to_clear_notes() {
    let (db, project) = setup_with_body();
    let a = ui(&db, manual(&project, 1, Some("A1")), None);
    db.with_conn(|conn| {
        conn.execute(
            "UPDATE undo_journal SET before_json = json_remove(before_json, '$.notes'),
                 after_json = json_remove(after_json, '$.notes')",
            [],
        )?;
        Ok(())
    })
    .unwrap();
    let mut edit = manual(&project, 2, None);
    edit.notes = Some(marked_body("初メモ"));
    let b = ui(&db, edit, None);
    ui(&db, manual(&project, 3, None), Some(&b));
    assert_eq!(
        codex_root_and_spans(&db, ENTRY)["notes"],
        marked_body("初メモ")
    );
    assert_rejected(&db, "version 2 conflict during journal restore", || {
        replay(&db, &project, &a, "undo")
    });
}

#[test]
fn renderer_undo_does_not_authorize_agent_create_undo_to_delete_added_body_spans() {
    let db = test_db();
    let project = insert_project(&db);
    let a = codex_history_renderer_create(&db, &project, ENTRY, Human, None).unwrap();
    let b = ui(&db, manual(&project, 1, Some("B")), None);
    replace(&db, vec![body_span()]);
    ui(&db, manual(&project, 2, Some("A")), Some(&b));
    assert_eq!(rows(&db), json!([body_span()]));
    assert_rejected(&db, "version 1 not found", || replay(&db, &project, &a, "undo"));
}

#[test]
fn incomplete_renderer_creation_guards_agent_create_undo() {
    let db = test_db();
    let project = insert_project(&db);
    let mut create = tracked_codex_create_payload(&project, ENTRY, "A", 2);
    create.content = Some(marked_body("本文"));
    let created = agent_codex_create_impl(&db, create.clone()).unwrap();
    codex_history_renderer_delete(&db, &project, ENTRY, 1, Undo, Some(&created)).unwrap();
    let context = codex_history_renderer_context(&db, Redo, Some(&created));
    create.request_id = Some(context.request_id.clone());
    create.surface = Some("manual".into());
    create.content = Some(marked_body("変更"));
    create.authorship_spans.clear();
    renderer_codex_create_impl(&db, create, context).unwrap();
    replace(&db, vec![body_span()]);
    assert_conflict(&db, || replay(&db, &project, &created, "undo"));
}

#[test]
fn legacy_delete_renderer_create_guards_adjacent_manual_undo() {
    let (db, project) = setup_with_body();
    let a = ui(&db, manual(&project, 1, Some("A1")), None);
    let deleted = delete(&db, &project, 2, true);
    db.with_conn(|conn| {
        conn.execute(
            "UPDATE undo_journal SET before_json = json_extract(before_json, '$.entry')
             WHERE op_kind='delete'",
            [],
        )?;
        Ok(())
    })
    .unwrap();
    let context = codex_history_renderer_context(&db, Undo, Some(&deleted));
    let mut create = tracked_codex_create_payload(&project, ENTRY, "A1", 0);
    create.request_id = Some(context.request_id.clone());
    create.surface = Some("manual".into());
    create.summary = Some("元値".into());
    create.content = Some(marked_body("変更"));
    create.authorship_spans.clear();
    renderer_codex_create_impl(&db, create, context).unwrap();
    assert_eq!(
        codex_journal_tokens(&db, ENTRY),
        vec![("update".into(), 1, 2), ("delete".into(), 2, 2)]
    );
    replace(&db, vec![body_span()]);
    assert_conflict(&db, || replay(&db, &project, &a, "undo"));
}

#[test]
fn incomplete_undo_does_not_authorize_an_agent_cascade_redo() {
    let (db, project) = setup_with_body();
    ui(&db, manual(&project, 1, Some("A1")), None);
    let deleted = delete(&db, &project, 2, true);
    undo_delete(&db, &project, &deleted, true);
    let mut edit = manual(&project, 3, Some("B"));
    edit.notes = Some(marked_body("初メモ"));
    let b = ui(&db, edit, None);
    ui(&db, manual(&project, 4, Some("A1")), Some(&b));
    assert_conflict(&db, || replay(&db, &project, &deleted, "redo"));
}

#[test]
fn agent_rejects_drift_in_each_restored_field() {
    let (db, project) = setup_with_body();
    let a = ui(&db, manual(&project, 1, Some("A1")), None);
    let original = db
        .with_conn(|conn| {
            load_undo_journal(conn, &project, a["undoJournalId"].as_str().unwrap())
        })
        .unwrap()
        .after_json
        .unwrap();
    for field in [
        "type", "name", "summary", "content", "aliases", "excludedAliases", "readings",
        "parentId", "icon", "contextMode", "childrenBudget", "notes",
    ] {
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE undo_journal SET after_json = json_set(?1, ?2, 'changed')",
                [&original, &format!("$.{field}")],
            )?;
            Ok(())
        })
        .unwrap();
        assert_conflict(&db, || replay(&db, &project, &a, "undo"));
    }
}

#[test]
fn agent_checks_only_fields_the_snapshot_would_write() {
    let (db, project) = setup_with_body();
    db.with_conn(|conn| {
        conn.execute("UPDATE codex_entries SET icon = 'different'", [])?;
        Ok(())
    })
    .unwrap();
    let a = ui(&db, manual(&project, 1, Some("A1")), None);
    db.with_conn(|conn| {
        conn.execute(
            "UPDATE undo_journal SET after_json = json_set(json_remove(after_json, '$.icon'),
             '$.type', NULL, '$.contextMode', NULL, '$.version', 88, '$.updatedAt', 'old',
             '$.childrenBudget', NULL)",
            [],
        )?;
        Ok(())
    })
    .unwrap();
    replay(&db, &project, &a, "undo").unwrap();
    assert_eq!(codex_root_and_spans(&db, ENTRY)["name"], "A");
}
