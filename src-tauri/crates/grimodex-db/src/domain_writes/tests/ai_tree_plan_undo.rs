use super::*;

const HISTORY_CONTROLS: [&str; 6] = [
    "original-transaction",
    "journal-lineage",
    "typed-writer",
    "occ",
    "change-event",
    "change-feed",
];

fn scaffold(
    request_id: &str,
    id: &str,
    parent_id: &str,
    node_type: &str,
) -> ApplyAiTreePlanPayload {
    let mut plan = ai_tree_payload(request_id);
    plan.kind = "scaffold".to_owned();
    let create = &mut plan.creates[0];
    create.id = id.to_owned();
    create.temp_id = Some("tmp:created".to_owned());
    create.parent_id = Some(parent_id.to_owned());
    create.node_type = node_type.to_owned();
    create.title = id.to_owned();
    plan.updates.clear();
    plan.ops = Some(vec![json!({
        "op": "create",
        "tempId": "tmp:created",
        "parentRef": parent_id,
        "nodeType": node_type,
        "title": id,
    })]);
    plan
}

fn undo_payload(receipt: &Value, request_id: &str) -> UndoAiTreePlanPayload {
    UndoAiTreePlanPayload {
        request_id: request_id.to_owned(),
        project_id: "p1".to_owned(),
        session_id: "ai-tree-session".to_owned(),
        updated_at: "2026-08-13T01:01:00Z".to_owned(),
        original_transaction_id: receipt["maintenanceTransactionId"]
            .as_str()
            .unwrap()
            .to_owned(),
        undo_journal_id: receipt["undoJournalId"].as_str().unwrap().to_owned(),
        authority_route: "history-replay".to_owned(),
        caller: "history-controller".to_owned(),
        controls: HISTORY_CONTROLS.map(str::to_owned).to_vec(),
        provenance: None,
        writes_authority_protected_field: false,
        expected_versions: serde_json::from_value(receipt["versions"].clone()).unwrap(),
    }
}

fn run_sql(db: &Database, sql: &str) {
    db.with_conn(|conn| Ok(conn.execute_batch(sql)?)).unwrap();
}

fn rows(db: &Database, sql: &str) -> Vec<serde_json::Map<String, Value>> {
    db.with_conn(|conn| Database::execute_with_conn(conn, sql, &[], "all"))
        .unwrap()
}

fn assert_refused_unchanged(
    db: &Database,
    payload: UndoAiTreePlanPayload,
    prefix: &str,
    detail: &str,
    related_rows: &str,
) {
    let queries = [
        "SELECT * FROM tree_nodes ORDER BY id",
        "SELECT * FROM narrative_scene_scope_bindings ORDER BY scene_id",
        "SELECT
            (SELECT count(*) FROM undo_journal) AS journal_count,
            (SELECT count(*) FROM idempotency_requests) AS request_count,
            (SELECT count(*) FROM change_events) AS change_count,
            (SELECT count(*) FROM narrative_change_transactions) AS transaction_count,
            (SELECT count(*) FROM narrative_change_events) AS feed_count",
        related_rows,
    ];
    let before = queries.map(|sql| rows(db, sql));
    let error = undo_ai_tree_plan(db, payload).unwrap_err().to_string();
    assert!(
        error.starts_with(prefix) && error.contains(detail),
        "{error}"
    );
    assert_eq!(queries.map(|sql| rows(db, sql)), before);
}

fn scaffold_with_scene() -> ApplyAiTreePlanPayload {
    let mut plan = scaffold("create-tree", "outline-folder", "root", "folder");
    plan.creates.push(AiTreePlanCreateInput {
        temp_id: Some("tmp:scene".to_owned()),
        id: "ai-scene".to_owned(),
        parent_id: Some("outline-folder".to_owned()),
        node_type: "scene".to_owned(),
        title: "AI Scene".to_owned(),
        sort_order: "a0".to_owned(),
        synopsis: None,
    });
    plan.ops.as_mut().unwrap().push(json!({
        "op": "create",
        "tempId": "tmp:scene",
        "parentRef": "tmp:created",
        "nodeType": "scene",
        "title": "AI Scene",
    }));
    plan
}

#[test]
fn ai_tree_plan_undo_resolves_stage_links_after_scene_delete() -> anyhow::Result<()> {
    let db = fixture();
    let receipt = apply_ai_tree_plan(&db, scaffold_with_scene())?;
    seed_pending_stage_links(&db, "ai-scene")?;
    undo_ai_tree_plan(&db, undo_payload(&receipt, "undo-create"))?;
    let resolved = rows(
        &db,
        "SELECT ref_id FROM session_work_task_links WHERE outcome = 'unknown' ORDER BY ref_id",
    );
    assert_eq!(json!(resolved), json!([{"ref_id":"a"}, {"ref_id":"b"}]));
    Ok(())
}

#[test]
fn ai_tree_plan_undo_accepts_untouched_scaffold_and_restores_moved_and_renamed_scene() {
    let db = fixture();
    let receipt = apply_ai_tree_plan(&db, scaffold_with_scene()).unwrap();
    run_sql(
        &db,
        "INSERT INTO chat_sessions (id, project_id, node_id) VALUES ('empty-chat', 'p1', 'ai-scene');
         INSERT INTO scene_beat_pov_cache (scene_id, pov_character_id) VALUES ('ai-scene', 'c1');
         INSERT INTO post_effect_annotations (id, project_id, scene_id, category, content)
            VALUES ('auto-annotation', 'p1', 'ai-scene', 'review', 'AI review');",
    );
    undo_ai_tree_plan(&db, undo_payload(&receipt, "undo-create")).unwrap();
    assert!(rows(
        &db,
        "SELECT id FROM tree_nodes WHERE id IN ('outline-folder', 'ai-scene')"
    )
    .is_empty());

    seed_ai_tree_authority(&db, "moved");
    let original = rows(
        &db,
        "SELECT parent_id, sort_order, title FROM tree_nodes WHERE id = 'moved'",
    );
    let receipt = apply_ai_tree_plan(&db, ai_tree_payload("move-and-rename")).unwrap();
    undo_ai_tree_plan(&db, undo_payload(&receipt, "undo-move-and-rename")).unwrap();
    assert!(rows(&db, "SELECT id FROM tree_nodes WHERE id = 'ai-folder'").is_empty());
    // root が元の鍵 a0 を持つので、取り消しは空いた鍵へ戻す。
    let mut expected = original;
    expected[0].insert("sort_order".to_owned(), json!("a0V"));
    assert_eq!(
        rows(
            &db,
            "SELECT parent_id, sort_order, title FROM tree_nodes WHERE id = 'moved'"
        ),
        expected,
    );
}

#[test]
fn ai_tree_plan_undo_refuses_a_pov_set_later_until_it_is_cleared() {
    let db = fixture();
    let plan = scaffold("pov-scene", "ai-scene", "root", "scene");
    let receipt = apply_ai_tree_plan(&db, plan).unwrap();
    let undo = undo_payload(&receipt, "undo-pov-scene");
    run_sql(
        &db,
        "UPDATE tree_nodes SET pov_character_id = 'c1' WHERE id = 'ai-scene'",
    );
    assert_refused_unchanged(
        &db,
        undo.clone(),
        ai_tree_plan_undo_guard::CONTENT_ADDED,
        "differs from the creation snapshot",
        "SELECT 1",
    );
    run_sql(
        &db,
        "UPDATE tree_nodes SET pov_character_id = NULL WHERE id = 'ai-scene'",
    );
    undo_ai_tree_plan(&db, undo).unwrap();
}

#[test]
fn ai_tree_plan_undo_refuses_manual_or_moved_children_and_retries_after_removal() {
    let db = fixture();
    seed_ai_tree_authority(&db, "moved");
    let receipt = apply_ai_tree_plan(&db, ai_tree_payload("with-move")).unwrap();
    let undo = undo_payload(&receipt, "undo-with-move");

    tree_node_create(
        &db,
        tree_create_payload("manual", "scene", "a1", Some("ai-folder")),
    )
    .unwrap();
    assert_refused_unchanged(
        &db,
        undo.clone(),
        ai_tree_plan_undo_guard::CONTENT_ADDED,
        "child node",
        "SELECT 1",
    );
    run_sql(
        &db,
        "DELETE FROM tree_nodes WHERE id = 'manual';
         INSERT INTO tree_nodes (id, project_id, node_type) VALUES ('archived-note', 'p1', 'note');
         UPDATE tree_nodes SET parent_id = 'ai-folder', archived_at = '2026-08-13'
          WHERE id = 'archived-note';",
    );
    assert_refused_unchanged(
        &db,
        undo.clone(),
        ai_tree_plan_undo_guard::CONTENT_ADDED,
        "child node",
        "SELECT 1",
    );
    run_sql(
        &db,
        "UPDATE tree_nodes SET parent_id = NULL WHERE id = 'archived-note'",
    );
    undo_ai_tree_plan(&db, undo).unwrap();
    assert_eq!(
        rows(&db, "SELECT id FROM tree_nodes WHERE id = 'archived-note'").len(),
        1
    );
}

const PLACEMENT_CONFLICT: &str = "AI_TREE_PLAN_PLACEMENT_CONFLICT:";

fn place(db: &Database, id: &str, parent: &str, order: &str) {
    let patch = json!({ "parentId": parent, "sortOrder": order });
    tree_node_patch(
        db,
        tree_patch_payload(
            id,
            serde_json::from_value(patch).unwrap(),
            None,
            "2026-08-13T01:00:10Z",
        ),
    )
    .unwrap();
}

fn rename_plan(db: &Database) -> ApplyAiTreePlanPayload {
    seed_ai_tree_authority(db, "moved");
    let mut plan = ai_tree_payload("rename");
    plan.creates.clear();
    plan.updates[0].placement = None;
    plan.ops.as_mut().unwrap().retain(|op| op["op"] == "rename");
    plan
}

#[test]
fn ai_tree_plan_concurrent_writers_preserve_scene_and_placement() {
    let db = fixture();
    let plan = rename_plan(&db);
    let start = std::sync::Barrier::new(2);
    std::thread::scope(|scope| {
        scope.spawn(|| {
            start.wait();
            apply_ai_tree_plan(&db, plan).unwrap();
        });
        start.wait();
        place(&db, "moved", "created-parent", "a0");
    });
    let scenes = rows(
        &db,
        "SELECT id, parent_id, title FROM tree_nodes WHERE project_id = 'p1' AND node_type = 'scene'",
    );
    assert_eq!(scenes.len(), 1);
    assert_eq!(scenes[0]["id"], "moved");
    assert_eq!(scenes[0]["parent_id"], "created-parent");
    assert_eq!(scenes[0]["title"], "Moved by AI");
    db.with_conn(|conn| {
        assert!(is_live_scene(conn, "p1", "moved")?);
        Ok(())
    })
    .unwrap();
}

#[test]
fn ai_tree_plan_undo_checks_placement_of_created_nodes() {
    let db = fixture();
    let receipt = apply_ai_tree_plan(&db, scaffold("make-scene", "ai-scene", "root", "scene"))
        .unwrap();
    place(&db, "ai-scene", "created-parent", "a0");
    assert_refused_unchanged(
        &db,
        undo_payload(&receipt, "undo-scene"),
        PLACEMENT_CONFLICT,
        "ai-scene",
        "SELECT 1",
    );
}

#[test]
fn ai_tree_plan_undo_checks_all_created_placements_before_content() {
    let db = fixture();
    let receipt = apply_ai_tree_plan(&db, scaffold_with_scene()).unwrap();
    run_sql(
        &db,
        "UPDATE tree_nodes SET version = version + 1 WHERE id IN ('outline-folder', 'ai-scene');
         UPDATE tree_nodes SET content = '{\"text\":\"本文\"}', sort_order = 'a1' WHERE id = 'ai-scene';",
    );
    assert_refused_unchanged(
        &db,
        undo_payload(&receipt, "undo-arrange"),
        PLACEMENT_CONFLICT,
        "ai-scene",
        "SELECT 1",
    );
}

fn redo_plan(mut plan: ApplyAiTreePlanPayload, receipt: &Value) -> ApplyAiTreePlanPayload {
    let undo = undo_payload(receipt, "unused");
    plan.request_id = "redo".to_owned();
    plan.updated_at = "2026-08-13T01:02:00Z".to_owned();
    plan.original_transaction_id = Some(undo.original_transaction_id);
    plan.undo_journal_id = Some(undo.undo_journal_id);
    plan.authority_route = undo.authority_route;
    plan.caller = undo.caller;
    plan.controls = undo.controls;
    plan.provenance = None;
    plan.redo = true;
    for update in &mut plan.updates {
        update.base_version += 2;
    }
    plan
}

#[test]
fn ai_tree_plan_history_checks_placement_and_accepts_matching_order() {
    let db = fixture();
    // root と moved の同じ鍵を分ける（同じ鍵の位置へ戻す書込みは、空き鍵へずれる）。
    run_sql(
        &db,
        "UPDATE tree_nodes SET sort_order = 'a3' WHERE id = 'root'",
    );
    let plan = rename_plan(&db);
    let receipt = apply_ai_tree_plan(&db, plan.clone()).unwrap();
    let undo = undo_payload(&receipt, "undo-rename");
    place(&db, "moved", "created-parent", "a0");
    assert_refused_unchanged(&db, undo.clone(), PLACEMENT_CONFLICT, "moved", "SELECT 1");
    let patch = json!({ "parentId": null, "sortOrder": "a0" });
    tree_node_patch(
        &db,
        tree_patch_payload(
            "moved",
            serde_json::from_value(patch).unwrap(),
            None,
            "2026-08-13T01:00:20Z",
        ),
    )
    .unwrap();
    undo_ai_tree_plan(&db, undo).unwrap();
    let redo = redo_plan(plan, &receipt);
    let patch = json!({ "sortOrder": "a2" });
    tree_node_patch(
        &db,
        tree_patch_payload(
            "moved",
            serde_json::from_value(patch).unwrap(),
            None,
            "2026-08-13T01:01:10Z",
        ),
    )
    .unwrap();
    let sql = "SELECT * FROM tree_nodes ORDER BY id";
    let before = rows(&db, sql);
    let error = apply_ai_tree_plan(&db, redo).unwrap_err().to_string();
    assert!(error.starts_with(PLACEMENT_CONFLICT), "{error}");
    assert_eq!(rows(&db, sql), before);
}

fn folder_plan(db: &Database, swap: bool) -> ApplyAiTreePlanPayload {
    run_sql(
        db,
        "UPDATE tree_nodes SET parent_id = 'root' WHERE id = 'created-parent';
         UPDATE tree_nodes SET parent_id = 'created-parent' WHERE id = 'moved';",
    );
    seed_ai_tree_authority(db, "created-parent");
    let mut plan = ai_tree_payload("arrange");
    plan.creates.clear();
    plan.updates = vec![AiTreePlanUpdateInput {
        id: "created-parent".to_owned(),
        base_version: 0,
        placement: Some(AiTreePlanPlacementInput {
            parent_id: None,
            sort_order: if swap { "a0" } else { "a1" }.to_owned(),
        }),
        title: None,
    }];
    plan.ops = Some(vec![json!({
        "op": "move", "nodeId": "created-parent", "newParentRef": null,
    })]);
    if swap {
        seed_ai_tree_authority(db, "root");
        plan.updates.push(AiTreePlanUpdateInput {
            id: "root".to_owned(),
            base_version: 0,
            placement: Some(AiTreePlanPlacementInput {
                parent_id: Some("created-parent".to_owned()),
                sort_order: "a1".to_owned(),
            }),
            title: None,
        });
        plan.ops.as_mut().unwrap().push(json!({
            "op": "move", "nodeId": "root", "newParentRef": "created-parent",
        }));
    }
    plan
}

#[test]
fn ai_tree_plan_undo_checks_folder_ancestry() {
    let db = fixture();
    let receipt = apply_ai_tree_plan(&db, folder_plan(&db, false)).unwrap();
    place(&db, "root", "created-parent", "a1");
    assert_refused_unchanged(
        &db,
        undo_payload(&receipt, "undo-arrange"),
        PLACEMENT_CONFLICT,
        "created-parent",
        "SELECT 1",
    );
    db.with_conn(|conn| {
        assert!(is_live_scene(conn, "p1", "moved")?);
        Ok(())
    })
    .unwrap();
}

#[test]
fn ai_tree_plan_history_uses_final_folder_placement() {
    let db = fixture();
    let plan = folder_plan(&db, true);
    let sql = "SELECT id, parent_id, sort_order FROM tree_nodes ORDER BY id";
    let original = rows(&db, sql);
    let receipt = apply_ai_tree_plan(&db, plan.clone()).unwrap();
    let forward = rows(&db, sql);
    undo_ai_tree_plan(&db, undo_payload(&receipt, "undo-arrange")).unwrap();
    assert_eq!(rows(&db, sql), original);
    let mut redo = redo_plan(plan, &receipt);
    redo.updates.reverse();
    apply_ai_tree_plan(&db, redo).unwrap();
    assert_eq!(rows(&db, sql), forward);
}

#[test]
fn ai_tree_plan_undo_refuses_body_save_and_versionless_edits() {
    for (edit, detail) in [
        ("UPDATE tree_nodes SET content = '{\"text\":\"本文\"}', version = version + 1 WHERE id = 'ai-scene'", "changed version"),
        ("UPDATE tree_nodes SET title = 'Manual rename' WHERE id = 'ai-scene'", "differs from the creation snapshot"),
    ] {
        let db = fixture();
        let receipt = apply_ai_tree_plan(&db, scaffold("make-scene", "ai-scene", "root", "scene"))
            .unwrap();
        run_sql(&db, edit);
        assert_refused_unchanged(
            &db, undo_payload(&receipt, "undo-scene"), ai_tree_plan_undo_guard::CONTENT_ADDED,
            detail, "SELECT 1",
        );
    }
}

#[test]
fn ai_tree_plan_undo_accepts_text_fields_typed_and_cleared_again() {
    let db = fixture();
    let receipt =
        apply_ai_tree_plan(&db, scaffold("cleared", "ai-scene", "root", "scene")).unwrap();
    for (value, at) in [
        ("typed", "2026-08-13T01:00:10Z"),
        ("", "2026-08-13T01:00:20Z"),
    ] {
        let patch = serde_json::from_value(json!({ "synopsis": value, "intent": value })).unwrap();
        tree_node_patch(&db, tree_patch_payload("ai-scene", patch, None, at)).unwrap();
    }
    undo_ai_tree_plan(&db, undo_payload(&receipt, "undo-cleared")).unwrap();
}

#[test]
fn ai_tree_plan_undo_refuses_child_from_a_later_plan() {
    let db = fixture();
    let earlier =
        apply_ai_tree_plan(&db, scaffold("earlier", "ai-folder", "root", "folder")).unwrap();
    let later =
        apply_ai_tree_plan(&db, scaffold("later", "ai-scene", "ai-folder", "scene")).unwrap();
    let undo_earlier = undo_payload(&earlier, "undo-earlier");
    assert_refused_unchanged(
        &db,
        undo_earlier.clone(),
        ai_tree_plan_undo_guard::CONTENT_ADDED,
        "child node",
        "SELECT 1",
    );
    undo_ai_tree_plan(&db, undo_payload(&later, "undo-later")).unwrap();
    undo_ai_tree_plan(&db, undo_earlier).unwrap();
}

#[test]
fn ai_tree_plan_undo_refuses_added_links_until_they_are_removed() {
    let db = fixture();
    let receipt = apply_ai_tree_plan(&db, scaffold("linked", "ai-scene", "root", "scene")).unwrap();
    let undo = undo_payload(&receipt, "undo-linked");
    run_sql(
        &db,
        "INSERT INTO foreshadows (id, project_id, title, created_at, updated_at)
            VALUES ('foreshadow', 'p1', 'Clue', 0, 0);
         INSERT INTO labels (id, project_id, name, color) VALUES ('label', 'p1', 'Label', '#000');
         INSERT INTO plot_threads (id, project_id) VALUES ('plot', 'p1');",
    );
    for (table, insert, remove, detail) in [
        (
            "editor_stickies",
            "INSERT INTO editor_stickies (id, project_id, document_key, tree_node_id)
                VALUES ('sticky', 'p1', 'tree:database:ai-scene', 'ai-scene')",
            "DELETE FROM editor_stickies WHERE id = 'sticky'",
            "sticky",
        ),
        (
            "foreshadow_setups",
            "INSERT INTO foreshadow_setups (id, foreshadow_id, scene_id, from_pos, to_pos, kind, created_at, updated_at)
                VALUES ('setup', 'foreshadow', 'ai-scene', 1, 2, 'explicit', 0, 0)",
            "DELETE FROM foreshadow_setups WHERE id = 'setup'",
            "foreshadow setup",
        ),
        (
            "foreshadow_payoffs",
            "INSERT INTO foreshadow_payoffs (id, foreshadow_id, scene_id, created_at, updated_at)
                VALUES ('payoff', 'foreshadow', 'ai-scene', 0, 0)",
            "DELETE FROM foreshadow_payoffs WHERE id = 'payoff'",
            "foreshadow payoff",
        ),
        (
            "foreshadows",
            "UPDATE foreshadows SET payoff_scene_id = 'ai-scene' WHERE id = 'foreshadow'",
            "UPDATE foreshadows SET payoff_scene_id = NULL WHERE id = 'foreshadow'",
            "foreshadow payoff",
        ),
        (
            "tree_node_labels",
            "INSERT INTO tree_node_labels (node_id, label_id) VALUES ('ai-scene', 'label')",
            "DELETE FROM tree_node_labels WHERE node_id = 'ai-scene'",
            "label",
        ),
        (
            "plot_thread_scene_links",
            "INSERT INTO plot_thread_scene_links (id, thread_id, node_id, phase_type)
                VALUES ('link', 'plot', 'ai-scene', 'introduce')",
            "DELETE FROM plot_thread_scene_links WHERE id = 'link'",
            "plot scene link",
        ),
        (
            "codex_entry_phases",
            "INSERT INTO codex_entry_phases (id, entry_id, anchor_node_id, label)
                VALUES ('phase', 'c1', 'ai-scene', 'Phase')",
            "DELETE FROM codex_entry_phases WHERE id = 'phase'",
            "phase anchor",
        ),
    ] {
        run_sql(&db, insert);
        assert_refused_unchanged(
            &db, undo.clone(), ai_tree_plan_undo_guard::CONTENT_ADDED, detail,
            &format!("SELECT * FROM {table}"),
        );
        run_sql(&db, remove);
    }
    undo_ai_tree_plan(&db, undo).unwrap();
}

#[test]
fn ai_tree_plan_undo_refuses_added_scene_content_until_removed() {
    let db = fixture();
    let receipt =
        apply_ai_tree_plan(&db, scaffold("scene-content", "ai-scene", "root", "scene")).unwrap();
    let undo = undo_payload(&receipt, "undo-scene-content");
    run_sql(
        &db,
        "INSERT INTO map_boards (id, project_id) VALUES ('board', 'p1');
         INSERT INTO post_effect_annotations (id, project_id, scene_id, category, content)
            VALUES ('annotation', 'p1', 'ai-scene', 'review', 'AI review');
         INSERT INTO plot_threads (id, project_id) VALUES ('plot', 'p1'), ('branch-plot', 'p1');
         INSERT INTO events (id, project_id, title) VALUES ('event', 'p1', 'Twist');",
    );
    for (query, insert, remove, detail) in [
        (
            "SELECT * FROM snippets WHERE id = 'linked-snippet'",
            "INSERT INTO snippets (id, project_id, scene_id)
                VALUES ('linked-snippet', 'p1', 'ai-scene')",
            "DELETE FROM snippets WHERE id = 'linked-snippet'",
            "snippet",
        ),
        (
            "SELECT * FROM chat_sessions WHERE id = 'manual-title-chat'",
            "INSERT INTO chat_sessions (id, project_id, node_id, title, title_manual)
                VALUES ('manual-title-chat', 'p1', 'ai-scene', 'My scene chat', 1)",
            "DELETE FROM chat_sessions WHERE id = 'manual-title-chat'",
            "scene chat",
        ),
        (
            "SELECT session.*, message.id AS message_id, message.role, message.content
                FROM chat_sessions AS session JOIN chat_messages AS message
                  ON message.session_id = session.id WHERE session.id = 'user-chat'",
            "INSERT INTO chat_sessions (id, project_id, node_id, title_manual)
                VALUES ('user-chat', 'p1', 'ai-scene', 0);
             INSERT INTO chat_messages (id, session_id, role, content)
                VALUES ('user-message', 'user-chat', 'user', 'Keep this idea')",
            "DELETE FROM chat_sessions WHERE id = 'user-chat'",
            "scene chat",
        ),
        (
            "SELECT * FROM map_node_positions WHERE id = 'placement'",
            "INSERT INTO map_node_positions (id, board_id, node_ref_type, tree_node_id, x, y)
                VALUES ('placement', 'board', 'scene', 'ai-scene', 10, 20)",
            "DELETE FROM map_node_positions WHERE id = 'placement'",
            "map placement",
        ),
        (
            "SELECT * FROM lint_ignored_diagnostics WHERE id = 'ignored'",
            "INSERT INTO lint_ignored_diagnostics
                (id, rule_id, scene_id, text_snippet, context_before, context_after, created_at)
                VALUES ('ignored', 'ja/quote-period', 'ai-scene', '本文', '', '', 0)",
            "DELETE FROM lint_ignored_diagnostics WHERE id = 'ignored'",
            "lint ignore",
        ),
        (
            "SELECT * FROM scene_codex_pins WHERE scene_id = 'ai-scene'",
            "INSERT INTO scene_codex_pins (scene_id, entry_id, created_at)
                VALUES ('ai-scene', 'c1', '2026-08-13T01:00:10Z')",
            "DELETE FROM scene_codex_pins WHERE scene_id = 'ai-scene' AND entry_id = 'c1'",
            "codex pin",
        ),
        (
            "SELECT * FROM post_effect_annotations WHERE scene_id = 'ai-scene' ORDER BY id",
            "INSERT INTO post_effect_annotations
                (id, project_id, scene_id, category, content, author_role, parent_id)
                VALUES ('reply', 'p1', 'ai-scene', 'review', 'My reply', 'user', 'annotation')",
            "DELETE FROM post_effect_annotations WHERE id = 'reply'",
            "annotation reply",
        ),
        (
            "SELECT * FROM trash_items WHERE id = 'trash'",
            "INSERT INTO trash_items
                (id, project_id, kind, sub_kind, origin_scene_id, preview_text, payload, char_count, deleted_at)
                VALUES ('trash', 'p1', 'text-fragment', 'text-fragment', 'ai-scene', 'Cut text', '{}', 8, '2026-08-13T01:00:10Z')",
            "DELETE FROM trash_items WHERE id = 'trash'",
            "trash item",
        ),
        (
            "SELECT * FROM plot_threads WHERE id = 'plot'",
            "UPDATE plot_threads SET start_node_id = 'ai-scene' WHERE id = 'plot'",
            "UPDATE plot_threads SET start_node_id = NULL WHERE id = 'plot'",
            "plot endpoint",
        ),
        (
            "SELECT * FROM plot_threads WHERE id = 'plot'",
            "UPDATE plot_threads SET end_node_id = 'ai-scene' WHERE id = 'plot'",
            "UPDATE plot_threads SET end_node_id = NULL WHERE id = 'plot'",
            "plot endpoint",
        ),
        (
            "SELECT * FROM plot_thread_branches WHERE id = 'branch'",
            "INSERT INTO plot_thread_branches
                (id, project_id, from_thread_id, to_thread_id, at_node_id, kind, semantic_key)
                VALUES ('branch', 'p1', 'plot', 'branch-plot', 'ai-scene', 'branch', 'plot|branch-plot|ai-scene|branch')",
            "DELETE FROM plot_thread_branches WHERE id = 'branch'",
            "plot branch",
        ),
        (
            "SELECT * FROM events WHERE id = 'event'",
            "UPDATE events SET reveal_scene_id = 'ai-scene' WHERE id = 'event'",
            "UPDATE events SET reveal_scene_id = NULL WHERE id = 'event'",
            "reveal scene link",
        ),
        (
            "SELECT * FROM events WHERE id = 'event'",
            "UPDATE events SET author_reveal_scene_id = 'ai-scene' WHERE id = 'event'",
            "UPDATE events SET author_reveal_scene_id = NULL WHERE id = 'event'",
            "author reveal scene link",
        ),
        (
            "SELECT * FROM scene_events WHERE scene_id = 'ai-scene'",
            "INSERT INTO scene_events (scene_id, event_id, incarnation_token)
                VALUES ('ai-scene', 'event', 'scene-event-link')",
            "DELETE FROM scene_events WHERE scene_id = 'ai-scene' AND event_id = 'event'",
            "chronicle scene link",
        ),
        (
            "SELECT * FROM content_versions WHERE id = 'manual-revision'",
            "INSERT INTO content_versions (id, entity_type, entity_id, content, version_number, snapshot_type)
                VALUES ('manual-revision', 'scene', 'ai-scene', '{}', 1, 'manual')",
            "DELETE FROM content_versions WHERE id = 'manual-revision'",
            "manual revision",
        ),
    ] {
        run_sql(&db, insert);
        assert_refused_unchanged(
            &db,
            undo.clone(),
            ai_tree_plan_undo_guard::CONTENT_ADDED,
            detail,
            query,
        );
        run_sql(&db, remove);
    }
    undo_ai_tree_plan(&db, undo).unwrap();
    assert!(rows(&db, "SELECT id FROM tree_nodes WHERE id = 'ai-scene'").is_empty());
}

#[test]
fn ai_tree_plan_undo_accepts_assistant_only_chat_and_automatic_revision() {
    let db = fixture();
    let receipt =
        apply_ai_tree_plan(&db, scaffold("auto-content", "ai-scene", "root", "scene")).unwrap();
    run_sql(
        &db,
        "INSERT INTO chat_sessions (id, project_id, node_id, title_manual)
            VALUES ('assistant-chat', 'p1', 'ai-scene', 0);
         INSERT INTO chat_messages (id, session_id, role, content)
            VALUES ('assistant-message', 'assistant-chat', 'assistant', 'An idea');
         INSERT INTO content_versions (id, entity_type, entity_id, content, version_number, snapshot_type)
            VALUES ('auto-revision', 'scene', 'ai-scene', '{}', 1, 'auto');",
    );
    undo_ai_tree_plan(&db, undo_payload(&receipt, "undo-auto-content")).unwrap();
    assert!(rows(&db, "SELECT id FROM tree_nodes WHERE id = 'ai-scene'").is_empty());
}

#[test]
fn ai_tree_plan_undo_keeps_existing_version_mismatch_and_checks_it_first() {
    let db = fixture();
    seed_ai_tree_authority(&db, "moved");
    let receipt = apply_ai_tree_plan(&db, ai_tree_payload("stale-move")).unwrap();
    let undo = undo_payload(&receipt, "undo-stale-move");
    run_sql(
        &db,
        "UPDATE tree_nodes SET version = version + 1 WHERE id = 'moved'",
    );
    let prefix = "AI_TREE_PLAN_VERSION_MISMATCH:";
    assert_refused_unchanged(&db, undo.clone(), prefix, "moved", "SELECT 1");
    run_sql(
        &db,
        "UPDATE tree_nodes SET version = version + 1 WHERE id = 'ai-folder'",
    );
    assert_refused_unchanged(&db, undo, prefix, "moved", "SELECT 1");
}

fn movement(id: &str, parent: &str, key: &str) -> AiTreePlanUpdateInput {
    AiTreePlanUpdateInput {
        id: id.into(),
        base_version: 0,
        placement: Some(AiTreePlanPlacementInput {
            parent_id: Some(parent.into()),
            sort_order: key.into(),
        }),
        title: None,
    }
}

#[test]
fn tree_order_plan_uses_the_final_sibling_positions() -> anyhow::Result<()> {
    let db = tree_sort_order::project()?;
    seed_ai_tree_authority(&db, "first");
    seed_ai_tree_authority(&db, "second");
    let mut plan = ai_tree_payload("swap");
    plan.creates.clear();
    plan.updates = vec![
        movement("second", "chapter", "a0"),
        movement("first", "chapter", "a1"),
    ];
    plan.ops = Some(vec![
        json!({"op":"move", "nodeId":"second", "newParentRef":"chapter", "pos":{}}),
        json!({"op":"move", "nodeId":"first", "newParentRef":"chapter", "pos":{}}),
    ]);
    let keys = || {
        rows(
            &db,
            "SELECT sort_order, version FROM tree_nodes WHERE parent_id = 'chapter' ORDER BY id",
        )
    };
    let receipt = apply_ai_tree_plan(&db, plan)?;
    assert_eq!(tree_sort_order::reading(&db)?, ["second", "first"]);
    assert_eq!(
        json!(keys()),
        json!([{"sort_order":"a1", "version":1}, {"sort_order":"a0", "version":1}])
    );
    undo_ai_tree_plan(&db, undo_payload(&receipt, "undo"))?;
    assert_eq!(tree_sort_order::reading(&db)?, ["first", "second"]);
    assert_eq!(
        json!(keys()),
        json!([{"sort_order":"a0", "version":2}, {"sort_order":"a1", "version":2}])
    );
    Ok(())
}

#[test]
fn tree_order_plan_shares_positions_between_creation_and_movement() -> anyhow::Result<()> {
    let db = tree_sort_order::project()?;
    seed_ai_tree_authority(&db, "second");
    let mut plan = scaffold("place", "created", "chapter", "scene");
    plan.kind = "reorganize".into();
    plan.creates[0].sort_order = "a1".into();
    plan.updates = vec![movement("second", "later", "a1")];
    plan.ops.as_mut().unwrap().push(json!({
        "op":"move", "nodeId":"second", "newParentRef":"later", "pos":{}
    }));
    let receipt = apply_ai_tree_plan(&db, plan)?;
    assert_eq!(tree_sort_order::reading(&db)?, ["first", "created"]);
    let key = |id| db.with_conn(|conn| select_tree_node(conn, "p1", id));
    assert_eq!(key("created")?["sortOrder"], "a1");
    assert_eq!(key("second")?["sortOrder"], "a1");
    undo_ai_tree_plan(&db, undo_payload(&receipt, "undo"))?;
    assert_eq!(key("second")?["sortOrder"], "a1");
    assert_eq!(tree_sort_order::reading(&db)?, ["first", "second"]);
    Ok(())
}

#[test]
fn tree_order_undo_uses_a_free_sibling_position() -> anyhow::Result<()> {
    let db = tree_sort_order::project()?;
    seed_ai_tree_authority(&db, "second");
    let mut plan = ai_tree_payload("move");
    plan.creates.clear();
    plan.updates = vec![movement("second", "later", "a1")];
    plan.ops = Some(vec![
        json!({"op":"move", "nodeId":"second", "newParentRef":"later", "pos":{}}),
    ]);
    let receipt = apply_ai_tree_plan(&db, plan)?;
    tree_node_create(
        &db,
        tree_create_payload("new", "scene", "a1", Some("chapter")),
    )?;
    undo_ai_tree_plan(&db, undo_payload(&receipt, "undo"))?;
    assert_eq!(tree_sort_order::reading(&db)?, ["first", "new", "second"]);
    Ok(())
}

#[test]
fn tree_order_replays_movement_with_a_distinct_sibling_key() -> anyhow::Result<()> {
    let db = tree_sort_order::project()?;
    seed_ai_tree_authority(&db, "second");
    let mut plan = ai_tree_payload("move");
    plan.creates.clear();
    plan.updates = vec![movement("second", "later", "a1")];
    plan.ops = Some(vec![
        json!({"op":"move", "nodeId":"second", "newParentRef":"later", "pos":{}}),
    ]);
    let receipt = apply_ai_tree_plan(&db, plan.clone())?;
    let undo = undo_payload(&receipt, "undo");
    let undone = undo_ai_tree_plan(&db, undo.clone())?;
    tree_node_create(
        &db,
        tree_create_payload("new", "scene", "a1", Some("later")),
    )?;
    let sibling = || {
        rows(
            &db,
            "SELECT sort_order, version FROM tree_nodes WHERE id = 'new'",
        )
    };
    let before = sibling();
    assert_eq!(before[0]["sort_order"], "a1");
    plan.updates[0].base_version = undone["versions"][0]["version"].as_i64().unwrap();
    plan.request_id = "redo".into();
    plan.original_transaction_id = Some(undo.original_transaction_id);
    plan.undo_journal_id = Some(undo.undo_journal_id);
    plan.authority_route = undo.authority_route;
    plan.caller = undo.caller;
    plan.controls = undo.controls;
    plan.provenance = None;
    plan.redo = true;
    let redone = apply_ai_tree_plan(&db, plan)?;
    assert_eq!(sibling(), before);
    assert_eq!(
        rows(
            &db,
            "SELECT sort_order FROM tree_nodes WHERE id = 'second' AND parent_id = 'later'"
        )[0]["sort_order"],
        "a2"
    );
    let mut again = undo_payload(&receipt, "again");
    again.expected_versions = serde_json::from_value(redone["versions"].clone())?;
    undo_ai_tree_plan(&db, again)?;
    assert_eq!(sibling(), before);
    assert_eq!(tree_sort_order::reading(&db)?, ["first", "second"]);
    Ok(())
}

/// 末尾の場面を保管し、同じ鍵で作った場面を AI が移し、保管を解いてから取り消す。
struct UndoneMove {
    db: Database,
    plan: ApplyAiTreePlanPayload,
    receipt: Value,
    undone: Value,
    applied: Vec<serde_json::Map<String, Value>>,
}

const POSITIONS: &str = "SELECT id, parent_id, sort_order FROM tree_nodes ORDER BY id";

// 時刻は requestId に入るので、呼ぶたびに変える。
fn archive(db: &Database, id: &str, at: Value, time: &str) -> anyhow::Result<()> {
    let patch = serde_json::from_value(json!({ "archivedAt": at }))?;
    tree_node_patch(db, tree_patch_payload(id, patch, None, time))?;
    Ok(())
}

fn undo_move_to_an_occupied_key() -> anyhow::Result<UndoneMove> {
    let db = tree_sort_order::project()?;
    archive(&db, "second", json!("now"), "2026-08-13T00:00:30Z")?;
    tree_node_create(
        &db,
        tree_create_payload("new", "scene", "a1", Some("chapter")),
    )?;
    seed_ai_tree_authority(&db, "new");
    let mut plan = ai_tree_payload("move");
    plan.creates.clear();
    plan.updates = vec![movement("new", "later", "a1")];
    plan.ops = Some(vec![
        json!({"op":"move", "nodeId":"new", "newParentRef":"later", "pos":{}}),
    ]);
    let receipt = apply_ai_tree_plan(&db, plan.clone())?;
    archive(&db, "second", Value::Null, "2026-08-13T01:00:30Z")?;
    let applied = rows(&db, POSITIONS);
    let undone = undo_ai_tree_plan(&db, undo_payload(&receipt, "undo"))?;
    let row = db.with_conn(|conn| select_tree_node(conn, "p1", "new"))?;
    assert_eq!(row["parentId"], "chapter");
    assert_ne!(row["sortOrder"], "a1");
    Ok(UndoneMove {
        db,
        plan,
        receipt,
        undone,
        applied,
    })
}

#[test]
fn tree_order_redo_accepts_the_key_written_by_undo() -> anyhow::Result<()> {
    let UndoneMove {
        db,
        plan,
        receipt,
        undone,
        applied,
    } = undo_move_to_an_occupied_key()?;
    let redone = apply_ai_tree_plan(&db, redo_plan(plan.clone(), &receipt))?;
    assert_eq!(rows(&db, POSITIONS), applied);
    assert_eq!(
        redone["versions"][0]["version"].as_i64(),
        undone["versions"][0]["version"]
            .as_i64()
            .map(|version| version + 1)
    );

    // 次の取り消しが鍵を変えない場合は、前の取り消しの鍵を残さない。
    archive(&db, "second", json!("now"), "2026-08-13T01:02:30Z")?;
    let mut again = undo_payload(&receipt, "undo-again");
    again.expected_versions = serde_json::from_value(redone["versions"].clone())?;
    let undone = undo_ai_tree_plan(&db, again)?;
    let row = db.with_conn(|conn| select_tree_node(conn, "p1", "new"))?;
    assert_eq!(row["sortOrder"], "a1");
    let mut redo = redo_plan(plan, &receipt);
    redo.request_id = "redo-again".to_owned();
    redo.updates[0].base_version = undone["versions"][0]["version"].as_i64().unwrap();
    apply_ai_tree_plan(&db, redo)?;
    let row = db.with_conn(|conn| select_tree_node(conn, "p1", "new"))?;
    assert_eq!(row["parentId"], "later");
    assert_eq!(row["sortOrder"], "a1");
    Ok(())
}

#[test]
fn tree_order_redo_refuses_a_move_after_undo() -> anyhow::Result<()> {
    for (parent, key) in [("chapter", "a3"), ("later", "a2")] {
        let UndoneMove {
            db, plan, receipt, ..
        } = undo_move_to_an_occupied_key()?;
        place(&db, "new", parent, key);
        let sql = "SELECT * FROM tree_nodes ORDER BY id";
        let before = rows(&db, sql);
        let error = apply_ai_tree_plan(&db, redo_plan(plan, &receipt))
            .unwrap_err()
            .to_string();
        assert!(error.starts_with(PLACEMENT_CONFLICT), "{error}");
        assert_eq!(rows(&db, sql), before);
    }
    Ok(())
}

#[test]
fn tree_order_redo_refuses_a_move_to_the_original_key_after_undo() -> anyhow::Result<()> {
    let UndoneMove {
        db, plan, receipt, ..
    } = undo_move_to_an_occupied_key()?;
    archive(&db, "second", json!("now"), "2026-08-13T01:00:05Z")?;
    place(&db, "new", "chapter", "a1");
    let row = db.with_conn(|conn| select_tree_node(conn, "p1", "new"))?;
    assert_eq!(row["parentId"], "chapter");
    assert_eq!(row["sortOrder"], "a1");
    let sql = "SELECT * FROM tree_nodes ORDER BY id";
    let before = rows(&db, sql);
    let error = apply_ai_tree_plan(&db, redo_plan(plan, &receipt))
        .unwrap_err()
        .to_string();
    assert!(error.starts_with(PLACEMENT_CONFLICT), "{error}");
    assert_eq!(rows(&db, sql), before);
    Ok(())
}

#[test]
fn tree_order_redo_without_a_recorded_undo_key_checks_the_original_key() -> anyhow::Result<()> {
    let UndoneMove {
        db, plan, receipt, ..
    } = undo_move_to_an_occupied_key()?;
    run_sql(
        &db,
        "UPDATE undo_journal SET after_json = json_remove(after_json, '$.restoredSortOrder')
          WHERE id = 'move'",
    );
    let error = apply_ai_tree_plan(&db, redo_plan(plan, &receipt))
        .unwrap_err()
        .to_string();
    assert!(error.starts_with(PLACEMENT_CONFLICT), "{error}");
    Ok(())
}

#[test]
fn tree_order_checks_plan_version_and_position_on_reopen() -> anyhow::Result<()> {
    let ws = tree_order_open::Workspace::new()?;
    let mut undo = ws.db(|db| {
        run_sql(db, "INSERT INTO projects (id, title) VALUES ('p1', 'One')");
        tree_node_create(db, tree_create_payload("root", "folder", "a0", None))?;
        let plan = scaffold("plan", "created", "root", "scene");
        let receipt = apply_ai_tree_plan(db, plan)?;
        run_sql(
            db,
            "INSERT INTO tree_nodes (id, project_id, parent_id, node_type, sort_order)
            VALUES ('peer', 'p1', 'root', 'note', 'a0'), ('bound', 'p1', 'root', 'note', 'a00')",
        );
        for id in ["peer", "bound"] {
            let fields = serde_json::from_value(json!({"title":id}))?;
            tree_node_patch(
                db,
                tree_patch_payload(id, fields, Some(0), "2026-08-13T00:00:00Z"),
            )?;
        }
        Ok(undo_payload(&receipt, "undo"))
    })?;
    ws.open()?;
    ws.db(|db| {
        let row = db.with_conn(|conn| select_tree_node(conn, "p1", "created"))?;
        assert_ne!(row["sortOrder"], "a0");
        // 配置の照合は、版と内容の照合より先に拒否する。
        assert_refused_unchanged(db, undo.clone(), PLACEMENT_CONFLICT, "created", "SELECT 1");
        let stale = undo.clone();
        undo.expected_versions[0].version = row["version"].as_i64().unwrap();
        run_sql(
            db,
            "UPDATE undo_journal SET after_json = json_set(after_json, '$.created[0].version',
                (SELECT version FROM tree_nodes WHERE id = 'created')) WHERE id = 'plan'",
        );
        assert_refused_unchanged(db, undo, PLACEMENT_CONFLICT, "created", "SELECT 1");
        // 鍵が記録と同じで版だけが違う場合は、版の照合で拒否する。
        run_sql(
            db,
            "UPDATE tree_nodes SET sort_order = 'a0' WHERE id = 'created'",
        );
        assert_refused_unchanged(
            db,
            stale,
            ai_tree_plan_undo_guard::CONTENT_ADDED,
            "changed version",
            "SELECT 1",
        );
        Ok(())
    })
}

#[test]
fn tree_order_checks_move_only_plan_version_on_reopen() -> anyhow::Result<()> {
    let ws = tree_order_open::Workspace::new()?;
    let undo = ws.db(|db| {
        run_sql(db, "INSERT INTO projects (id, title) VALUES ('p1', 'One')");
        tree_node_create(db, tree_create_payload("root", "folder", "a0", None))?;
        run_sql(
            db,
            "INSERT INTO tree_nodes (id, project_id, parent_id, node_type, sort_order)
             VALUES ('first', 'p1', 'root', 'folder', 'a0')",
        );
        tree_node_create(db, tree_create_payload("moved", "folder", "a1", None))?;
        seed_ai_tree_authority(db, "moved");
        let mut plan = ai_tree_payload("move");
        plan.creates.clear();
        plan.updates = vec![movement("moved", "root", "a1")];
        plan.ops = Some(vec![
            json!({"op":"move", "nodeId":"moved", "newParentRef":"root", "pos":{}}),
        ]);
        let receipt = apply_ai_tree_plan(db, plan)?;
        run_sql(db, "UPDATE tree_nodes SET sort_order='a1' WHERE id='first'");
        Ok(undo_payload(&receipt, "undo-move"))
    })?;
    ws.open()?;
    ws.db(|db| {
        let row = db.with_conn(|conn| select_tree_node(conn, "p1", "moved"))?;
        assert_ne!(row["sortOrder"], "a1");
        assert_eq!(row["version"], undo.expected_versions[0].version + 1);
        assert_refused_unchanged(
            db,
            undo,
            "AI_TREE_PLAN_VERSION_MISMATCH:",
            "moved",
            "SELECT 1",
        );
        Ok(())
    })
}

#[test]
fn tree_order_redo_records_and_checks_the_persisted_key() -> anyhow::Result<()> {
    let db = tree_sort_order::project()?;
    let mut plan = scaffold("forward", "created", "chapter", "scene");
    plan.creates[0].sort_order = "a2".into();
    let receipt = apply_ai_tree_plan(&db, plan.clone())?;
    assert_eq!(
        tree_sort_order::reading(&db)?,
        ["first", "second", "created"]
    );
    run_sql(
        &db,
        "UPDATE undo_journal SET after_json = json_remove(after_json, '$.writtenSortOrder')
          WHERE id = 'forward'",
    );
    let undo = undo_payload(&receipt, "undo");
    undo_ai_tree_plan(&db, undo.clone())?;
    assert_eq!(tree_sort_order::reading(&db)?, ["first", "second"]);
    tree_node_create(
        &db,
        tree_create_payload("new", "scene", "a2", Some("chapter")),
    )?;
    assert_eq!(tree_sort_order::reading(&db)?, ["first", "second", "new"]);
    plan.request_id = "redo".into();
    plan.original_transaction_id = Some(undo.original_transaction_id);
    plan.undo_journal_id = Some(undo.undo_journal_id);
    plan.authority_route = undo.authority_route;
    plan.caller = undo.caller;
    plan.controls = undo.controls;
    plan.provenance = None;
    plan.redo = true;
    let redone = apply_ai_tree_plan(&db, plan)?;
    assert_eq!(
        tree_sort_order::reading(&db)?,
        ["first", "second", "new", "created"]
    );
    let journal = rows(
        &db,
        "SELECT after_json FROM undo_journal WHERE id = 'forward'",
    );
    let after: Value = serde_json::from_str(journal[0]["after_json"].as_str().unwrap())?;
    assert_eq!(after["created"][0]["sortOrder"], "a2");
    assert_eq!(after["writtenSortOrder"]["created"], "a3");
    let mut again = undo_payload(&receipt, "again");
    again.expected_versions = serde_json::from_value(redone["versions"].clone())?;
    run_sql(
        &db,
        "UPDATE tree_nodes SET sort_order = 'a2' WHERE id = 'created'",
    );
    assert_refused_unchanged(
        &db,
        again.clone(),
        PLACEMENT_CONFLICT,
        "created",
        "SELECT 1",
    );
    run_sql(
        &db,
        "UPDATE tree_nodes SET sort_order = 'a3' WHERE id = 'created'",
    );
    undo_ai_tree_plan(&db, again)?;
    assert_eq!(tree_sort_order::reading(&db)?, ["first", "second", "new"]);
    Ok(())
}

#[test]
fn ai_tree_plan_undo_rejects_a_parent_child_cycle_before_redo() -> anyhow::Result<()> {
    let db = fixture();
    run_sql(
        &db,
        "UPDATE tree_nodes SET parent_id = 'root' WHERE id = 'created-parent'",
    );
    seed_ai_tree_authority(&db, "created-parent");
    seed_ai_tree_authority(&db, "root");

    let mut lift_parent = ai_tree_payload("lift-parent");
    lift_parent.creates.clear();
    lift_parent.updates = vec![AiTreePlanUpdateInput {
        id: "created-parent".into(),
        base_version: 0,
        placement: Some(AiTreePlanPlacementInput {
            parent_id: None,
            sort_order: "a1".into(),
        }),
        title: None,
    }];
    lift_parent.ops = Some(vec![json!({
        "op": "move", "nodeId": "created-parent", "newParentRef": null,
    })]);
    let receipt = apply_ai_tree_plan(&db, lift_parent)?;
    let mut move_root = ai_tree_payload("move-root-under-parent");
    move_root.creates.clear();
    move_root.updates = vec![AiTreePlanUpdateInput {
        id: "root".into(),
        base_version: 0,
        placement: Some(AiTreePlanPlacementInput {
            parent_id: Some("created-parent".into()),
            sort_order: "a0".into(),
        }),
        title: None,
    }];
    move_root.ops = Some(vec![json!({
        "op": "move", "nodeId": "root", "newParentRef": "created-parent", "pos": {},
    })]);
    apply_ai_tree_plan(&db, move_root)?;

    let before = rows(
        &db,
        "SELECT id, parent_id FROM tree_nodes WHERE id IN ('created-parent', 'root') ORDER BY id",
    );
    assert_eq!(before[0]["parent_id"], Value::Null);
    assert_eq!(before[1]["parent_id"], "created-parent");

    let error = undo_ai_tree_plan(&db, undo_payload(&receipt, "undo-lift-parent"))
        .expect_err("restoring the old parent would create a cycle")
        .to_string();
    assert!(error.contains("would create a cycle"), "{error}");
    assert_eq!(
        rows(
            &db,
            "SELECT id, parent_id FROM tree_nodes WHERE id IN ('created-parent', 'root') ORDER BY id",
        ),
        before,
    );
    Ok(())
}

#[test]
fn ai_tree_plan_redo_preserves_nodes_added_after_undo() {
    let db = fixture();
    let mut plan = scaffold("forward", "ai-folder", "root", "folder");
    let receipt = apply_ai_tree_plan(&db, plan.clone()).unwrap();
    let undo = undo_payload(&receipt, "undo");
    undo_ai_tree_plan(&db, undo.clone()).unwrap();
    run_sql(
        &db,
        "INSERT INTO tree_nodes (id, project_id, parent_id, node_type, sort_order, content)
            VALUES ('new-scene', 'p1', 'root', 'scene', 'a1', '{\"text\":\"New body\"}');",
    );
    let new_scene_sql = "SELECT * FROM tree_nodes WHERE id = 'new-scene'";
    let new_scene = rows(&db, new_scene_sql);
    plan.request_id = "redo".to_owned();
    plan.updated_at = "2026-08-13T01:02:00Z".to_owned();
    plan.original_transaction_id = Some(undo.original_transaction_id.clone());
    plan.undo_journal_id = Some(undo.undo_journal_id.clone());
    plan.authority_route = undo.authority_route;
    plan.caller = undo.caller;
    plan.controls = undo.controls;
    plan.provenance = None;
    plan.redo = true;
    let redone = apply_ai_tree_plan(&db, plan).unwrap();
    assert_eq!(rows(&db, new_scene_sql), new_scene);
    // The renderer keeps the forward ids and sends only the versions of the redo.
    let mut second_undo = undo_payload(&receipt, "undo-after-redo");
    second_undo.expected_versions = undo_payload(&redone, "unused").expected_versions;
    second_undo.updated_at = "2026-08-13T01:03:00Z".to_owned();
    undo_ai_tree_plan(&db, second_undo).unwrap();
    assert_eq!(rows(&db, new_scene_sql), new_scene);
}

#[test]
fn ai_tree_plan_undo_refuses_sticky_added_after_redo() {
    let db = fixture();
    let mut plan = scaffold("forward", "ai-scene", "root", "scene");
    let receipt = apply_ai_tree_plan(&db, plan.clone()).unwrap();
    let undo = undo_payload(&receipt, "undo");
    undo_ai_tree_plan(&db, undo.clone()).unwrap();
    plan.request_id = "redo".to_owned();
    plan.updated_at = "2026-08-13T01:02:00Z".to_owned();
    plan.original_transaction_id = Some(undo.original_transaction_id);
    plan.undo_journal_id = Some(undo.undo_journal_id);
    plan.authority_route = undo.authority_route;
    plan.caller = undo.caller;
    plan.controls = undo.controls;
    plan.provenance = None;
    plan.redo = true;
    let redone = apply_ai_tree_plan(&db, plan).unwrap();
    run_sql(
        &db,
        "INSERT INTO editor_stickies (id, project_id, document_key, tree_node_id)
            VALUES ('sticky', 'p1', 'tree:database:ai-scene', 'ai-scene')",
    );

    let mut second_undo = undo_payload(&receipt, "undo-after-redo");
    second_undo.expected_versions = serde_json::from_value(redone["versions"].clone()).unwrap();
    second_undo.updated_at = "2026-08-13T01:03:00Z".to_owned();
    assert_refused_unchanged(
        &db,
        second_undo,
        ai_tree_plan_undo_guard::CONTENT_ADDED,
        "sticky",
        "SELECT * FROM editor_stickies WHERE id = 'sticky'",
    );
}

/// 作った場面の範囲が動いた後の取り消しとやり直しでも、範囲の書込みが続く。
#[test]
fn ai_tree_plan_redo_keeps_a_scene_scope_write_accepted() {
    let db = fixture();
    let plan = scaffold("forward", "ai-scene", "root", "scene");
    let receipt = apply_ai_tree_plan(&db, plan.clone()).unwrap();
    let move_parent = |sort_order: &str, updated_at: &str| {
        let patch = json!({ "sortOrder": sort_order });
        tree_node_patch(
            &db,
            tree_patch_payload(
                "root",
                serde_json::from_value(patch).unwrap(),
                None,
                updated_at,
            ),
        )
        .unwrap();
    };
    move_parent("a5", "2026-08-13T01:00:20Z");
    let scope_events = "SELECT object_key_json FROM narrative_change_events
          WHERE json_extract(object_key_json, '$.kind') = 'scene-scope'
            AND json_extract(object_key_json, '$.sceneId') = 'ai-scene'";
    assert_eq!(rows(&db, scope_events).len(), 1);
    undo_ai_tree_plan(&db, undo_payload(&receipt, "undo")).unwrap();
    let redone = apply_ai_tree_plan(&db, redo_plan(plan.clone(), &receipt)).unwrap();
    move_parent("a6", "2026-08-13T01:02:20Z");

    // 2 巡目も、前向きの受け取りの id と、やり直しの版で送る。
    let mut second_undo = undo_payload(&receipt, "undo-after-redo");
    second_undo.expected_versions = undo_payload(&redone, "unused").expected_versions;
    second_undo.updated_at = "2026-08-13T01:03:00Z".to_owned();
    undo_ai_tree_plan(&db, second_undo).unwrap();
    let mut second_redo = redo_plan(plan, &receipt);
    second_redo.request_id = "redo-again".to_owned();
    second_redo.updated_at = "2026-08-13T01:04:00Z".to_owned();
    apply_ai_tree_plan(&db, second_redo).unwrap();
    move_parent("a7", "2026-08-13T01:04:20Z");
}
