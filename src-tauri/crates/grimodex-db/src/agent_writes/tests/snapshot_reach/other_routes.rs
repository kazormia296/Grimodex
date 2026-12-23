use super::*;

#[test]
fn labels_restore_does_not_cut_off_the_last_codex_edit() {
    let db = test_db();
    let r = Run::new(&db);
    r.ai("first", T1, json!({"content":CODE}));
    let first = r.save("first");
    r.ai("later", T2, json!({"content":CODE}));
    r.restore(&r.save("later"));
    r.edit(json!({"name":"B"}));
    r.restore(&first);
    r.edit(json!({"name":"B"}));
    let before = codex_spans(&db, ENTRY);
    // labelApi.createLabel の Drizzle 書込みと記録。
    db.execute_renderer(
        "INSERT INTO labels(id,project_id,name,color,sort_order,created_at) VALUES(?,?,?,?,0,?)",
        &[json!("l"), json!(PROJECT), json!("L"), json!("#123456"), json!(T2)], "run",
    ).unwrap();
    db.append_renderer_change_events(PROJECT, "sess", &[AppendChangeEvent {
        event_uid: "label".into(), scene_id: None, domain: "labels".into(),
        op_type: "label.create".into(), entity_type: Some("label".into()), entity_id: Some("l".into()),
        payload: json!({"labelId":"l","name":"L","color":"#123456"}).to_string(),
        timestamp: chrono::Utc::now().timestamp_millis(),
    }]).unwrap();
    let version = r.version();
    assert!(r.restore_scope(&first, RestoreScope::Labels));
    assert_eq!(r.version(), version);
    r.delete_undo();
    assert_eq!(codex_spans(&db, ENTRY), before);
}

#[test]
fn trash_assigns_a_new_id_instead_of_reusing_the_deleted_journals() {
    let db = test_db();
    let r = Run::new(&db);
    r.ai("first", T1, json!({"content":CODE}));
    codex_history_renderer_delete(&db, PROJECT, ENTRY, 2, Human, None).unwrap();
    let payload = json!({
        "originalId":ENTRY, "name":"A", "category":"character", "body":CODE, "summary":"",
        "contextMode":"hidden", "childrenBudget":"compact", "fields":[], "links":[], "imageRefs":[]
    });
    crate::trash_bin::create(&db, serde_json::from_value(json!({
        "id":"trash", "projectId":PROJECT, "kind":"structure-item", "subKind":"codex-entry",
        "originCodexId":null, "previewText":"A", "payload":payload.to_string(),
        "charCount":2, "isInteresting":false, "deletedAt":T2
    })).unwrap()).unwrap();
    let restored = crate::trash_bin::restore(&db, serde_json::from_value(json!({
        "requestId":"restore", "sessionId":"sess", "projectId":PROJECT, "itemId":"trash"
    })).unwrap()).unwrap();
    assert_ne!(restored.new_id, ENTRY);
    let root = db.with_conn(|c| collect_codex_entry_snapshot(c, &restored.new_id)).unwrap();
    assert_eq!(root["version"], 0);
    assert_eq!(root["content"], CODE);
    assert!(codex_journal_tokens(&db, &restored.new_id).is_empty());
    assert!(!codex_journal_tokens(&db, ENTRY).is_empty());
}

#[test]
fn delete_undo_advances_the_version_and_keeps_the_same_source_twice() {
    let db = test_db();
    let r = Run::new(&db);
    r.ai("first", T1, json!({"content":CODE}));
    let before = codex_spans(&db, ENTRY);
    r.delete_undo();
    let once = codex_spans(&db, ENTRY);
    r.delete_undo();
    assert_eq!(r.version(), 4);
    assert_eq!(once, before);
    assert_eq!(codex_spans(&db, ENTRY), before);
}

#[test]
fn manual_create_redo_reuses_only_the_original_empty_entry() {
    let db = test_db();
    let r = Run::setup(&db);
    let create = |origin, receipt: Option<&Value>| {
        let context = codex_history_renderer_context(&db, origin, receipt);
        renderer_codex_create_wire_impl(&db, serde_json::from_value(json!({
            "projectId":PROJECT, "entryId":ENTRY, "sessionId":"sess", "requestId":context.request_id,
            "surface":"manual", "typeSlug":"character", "name":"A", "authorshipSpans":[]
        })).unwrap(), context).unwrap()
    };
    let created = create(Human, None);
    codex_history_renderer_delete(&db, PROJECT, ENTRY, 1, Undo, Some(&created)).unwrap();
    create(Redo, Some(&created));
    assert_eq!(r.version(), 1);
    assert_eq!(r.spans(), json!([]));
    r.delete_undo();
    assert_eq!(r.spans(), json!([]));
}

#[test]
fn redoing_a_create_after_undoing_the_ai_edit_keeps_the_empty_body() {
    let db = test_db();
    let (r, created) = Run::create(&db);
    let edit = r.ai("first", T1, json!({"content":CODE}));
    r.replay(&edit, "undo");
    r.replay(&created, "undo");
    assert_eq!(table_count(&db, "codex_entries"), 0);
    r.replay(&created, "redo");
    assert_eq!(r.version(), 4);
    assert_eq!(r.root()["content"], "{}");
    assert_eq!(r.spans(), json!([]));
    r.delete_undo();
    assert_eq!(r.spans(), json!([]));
}

#[test]
fn backup_restores_the_journal_with_the_entry_not_the_future_writes() {
    let dir = crate::agent_runs_schema_tests::temp_workspace();
    std::fs::create_dir(dir.join("backups")).unwrap();
    let db = Database::new(&dir.join("grimodex.db")).unwrap();
    db.migrate().unwrap();
    let r = Run::new(&db);
    r.ai("first", T1, json!({"content":CODE}));
    let before = codex_spans(&db, ENTRY);
    let journals = codex_journal_tokens(&db, ENTRY);
    let file = "grimodex-20260101-000000.db";
    db.backup_to(&dir.join("backups").join(file)).unwrap();
    r.ai("later", T2, json!({"content":CODE}));
    assert_eq!(r.spans()[0][5], "later:main");
    assert_eq!(r.version(), 3);
    let authority = crate::WorkspaceAuthority::from_database_for_test(db, dir.clone()).unwrap();
    let state = crate::WorkspaceState {
        inner: std::sync::Mutex::new(Some(crate::ActiveWorkspace::new(authority))),
        safe_mode: Default::default(),
        switching: crate::WorkspaceLifecycleCompatibilityView::new(false),
        open_lock: Default::default(),
    };
    crate::backup_restore::restore_backup_core(&state, file, || {}).unwrap();
    let after = crate::with_db_state(&state, |db| {
        let r = Run(db);
        assert_eq!(r.version(), 2);
        assert_eq!(codex_spans(db, ENTRY), before);
        assert_eq!(codex_journal_tokens(db, ENTRY), journals);
        r.delete_undo();
        Ok(codex_spans(db, ENTRY))
    }).unwrap();
    drop(state);
    std::fs::remove_dir_all(dir).unwrap();
    assert_eq!(after, before);
}
