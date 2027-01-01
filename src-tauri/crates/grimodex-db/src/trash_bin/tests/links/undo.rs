use super::*;
use crate::domain_writes;
use serde_json::from_value;

fn replay(db: &Database, deleted: &Value, request: &str, redo: bool) -> anyhow::Result<Value> {
    let mut wire = json!({
        "projectId":PROJECT,"sessionId":"session","requestId":request,"eventUid":request,
        "authorityRoute":"history-replay","caller":"history-controller",
        "controls":["original-transaction","journal-lineage","typed-writer","occ","change-event","change-feed"],
        "originalTransactionId":deleted["maintenanceTransactionId"],"undoJournalId":deleted["undoJournalId"]
    });
    if redo {
        wire["origin"] = json!("redo");
        wire["nodeId"] = json!("s");
        wire["collectLinks"] = json!(true);
        domain_writes::tree_node_delete_wire_with_authority(
            db,
            from_value(wire.clone())?,
            Some(from_value(wire)?),
        )
    } else {
        wire["origin"] = json!("undo");
        wire["id"] = json!("s");
        wire["nodeType"] = json!("scene");
        wire["title"] = json!("S");
        wire["sortOrder"] = json!("a0");
        wire["linkReceiptId"] = deleted["sceneLinkSnapshots"][0]["receiptId"].clone();
        domain_writes::tree_node_create_wire_with_authority(
            db,
            from_value(wire.clone())?,
            Some(from_value(wire)?),
        )
    }
}

const SCENE: &str = "INSERT INTO tree_nodes(id,project_id,node_type,title,sort_order,content)
    VALUES('s','default-project','scene','S','a0','{}');";

#[test]
fn scene_undo_links_取消しの再送で二重に書かない() -> anyhow::Result<()> {
    let db = test_db();
    scene_sql(&db, SCENE)?;
    scene_sql(&db, "INSERT INTO codex_entries(id,project_id,type) VALUES('x','default-project','lore');
        INSERT INTO codex_entry_phases(id,entry_id,label,anchor_node_id,context_mode_override)
            VALUES('h','x','H','s','hidden');
        INSERT INTO snippets(id,project_id,title,content,scene_id) VALUES('n','default-project','N','{}','s');
        INSERT INTO events(id,project_id,reveal_scene_id,author_reveal_scene_id) VALUES('e','default-project','s','s');
        INSERT INTO scene_events(scene_id,event_id,kind,incarnation_token) VALUES('s','e','draw','token');
        INSERT INTO plot_threads(id,project_id,start_node_id) VALUES('t','default-project','s'),('v','default-project',NULL);
        INSERT INTO plot_thread_scene_links(id,thread_id,node_id,phase_type,sort_order,semantic_key)
            VALUES('l','t','s','turn','aa','t|s|turn');
        INSERT INTO plot_thread_branches(id,project_id,from_thread_id,to_thread_id,at_node_id,kind,semantic_key)
            VALUES('b','default-project','t','v','s','branch','t|v|s|branch');")?;
    let deleted = delete_scene(&db, "s")?;
    record(&db, "item", "scene", "s", &deleted["sceneLinkSnapshots"][0])?;
    let first = replay(&db, &deleted, "undo", false)?;
    assert_eq!(first["skippedLinks"], json!([]));
    assert_eq!(replay(&db, &deleted, "undo", false)?, first);
    for sql in [
        "SELECT count(*) FROM events WHERE reveal_scene_id='s' AND author_reveal_scene_id='s' AND version=1",
        "SELECT count(*) FROM scene_events WHERE scene_id='s' AND kind='draw' AND incarnation_token='token'",
        "SELECT count(*) FROM snippets WHERE scene_id='s'",
        "SELECT count(*) FROM codex_entry_phases WHERE anchor_node_id='s' AND context_mode_override='hidden'",
        "SELECT count(*) FROM plot_threads WHERE start_node_id='s'",
        "SELECT count(*) FROM plot_thread_scene_links WHERE node_id='s'",
        "SELECT count(*) FROM plot_thread_branches WHERE at_node_id='s'",
        "SELECT count(*) FROM narrative_change_events WHERE canonical_change_event_uid='undo' AND object_key_json->>'eventId'='e'",
    ] {
        assert_eq!(count(&db, sql)?, 1, "{sql}");
    }
    Ok(())
}

#[test]
fn scene_undo_pin_label_やり直しの新しい控えで戻す() -> anyhow::Result<()> {
    let db = test_db();
    scene_sql(&db, SCENE)?;
    scene_sql(&db, "INSERT INTO codex_entries(id,project_id,type) VALUES('x','default-project','lore');
        INSERT INTO scene_codex_pins VALUES('s','x','t');
        INSERT INTO labels(id,project_id,name,color) VALUES('a','default-project','A','#000'),('b','default-project','B','#fff');
        INSERT INTO tree_node_labels VALUES('s','a');")?;
    let mut deleted = delete_scene(&db, "s")?;
    for (request, label) in [("first", "a"), ("second", "b")] {
        if label == "b" {
            scene_sql(
                &db,
                "UPDATE tree_node_labels SET label_id='b' WHERE node_id='s'",
            )?;
            let redo = replay(&db, &deleted, "redo", true)?;
            assert_ne!(redo["sceneLinkSnapshots"], deleted["sceneLinkSnapshots"]);
            deleted["sceneLinkSnapshots"] = redo["sceneLinkSnapshots"].clone();
        }
        assert_eq!(
            replay(&db, &deleted, request, false)?["skippedLinks"],
            json!([])
        );
        assert_eq!(count(&db, "SELECT count(*) FROM scene_codex_pins WHERE scene_id='s' AND entry_id='x' AND created_at='t'")?, 1);
        assert_eq!(count(&db, "SELECT count(*) FROM scene_codex_mentions WHERE scene_id='s' AND codex_entry_id='x'")?, 1);
        assert_eq!(
            json!(db.execute(
                "SELECT label_id FROM tree_node_labels WHERE node_id='s'",
                &[],
                "all"
            )?),
            json!([{"label_id":label}])
        );
    }
    Ok(())
}

#[test]
fn scene_undo_付け替え先が消えても元の開示や回収先を書かない() -> anyhow::Result<()> {
    let db = test_db();
    scene_sql(&db, SCENE)?;
    scene_sql(&db, "INSERT INTO tree_nodes(id,project_id,node_type) VALUES('next','default-project','scene');
        INSERT INTO events(id,project_id,reveal_scene_id,author_reveal_scene_id) VALUES('e','default-project','s','s');
        INSERT INTO codex_entries(id,project_id,type) VALUES('x','default-project','lore');
        INSERT INTO codex_entry_phases(id,entry_id,label,anchor_node_id,context_mode_override)
            VALUES('h','x','H','s','hidden');
        INSERT INTO foreshadows(id,project_id,title,payoff_scene_id,created_at,updated_at)
            VALUES('f','default-project','F','s',0,0);
        INSERT INTO foreshadow_payoffs(id,foreshadow_id,scene_id,is_primary,semantic_key,created_at,updated_at)
            VALUES('p','f','s',1,'f|s||',6,7);
        INSERT INTO snippets(id,project_id,title,content,scene_id) VALUES('n','default-project','N','{}','s');")?;
    let deleted = delete_scene(&db, "s")?;
    let update = json!({
        "projectId":PROJECT,"sessionId":"session","surface":"manual","requestId":"move","eventUid":"move",
        "origin":"human","authorityRoute":"human-direct","caller":"human-ui",
        "controls":["runtime-policy","actor-context","typed-writer","occ","change-event","change-feed"],
        "eventId":"e","baseVersion":0,"authorRevealSceneId":"next"
    });
    crate::agent_writes::agent_event_update_with_authority_impl(
        &db,
        from_value(update.clone())?,
        from_value(update)?,
    )?;
    payoff::edit(&db, "move-f", json!({"payoffSceneId":"next"}))?;
    crate::codex_writes::agent_codex_mutate_impl(
        &db,
        from_value(json!({
            "operation":"phase.update","projectId":PROJECT,"requestId":"move-h","sessionId":"session",
            "eventUid":"move-h","origin":"human","surface":"manual","phaseId":"h","baseVersion":0,
            "anchorNodeId":"next"
        }))?,
    )?;
    delete_scene(&db, "next")?;
    let result = replay(&db, &deleted, "undo", false)?;
    assert_eq!(count(&db, "SELECT count(*) FROM events WHERE author_reveal_scene_id IS NULL AND reveal_scene_id='s'")?, 1);
    assert_eq!(
        count(
            &db,
            "SELECT count(*) FROM foreshadows WHERE payoff_scene_id IS NULL"
        )?,
        1
    );
    assert_eq!(count(&db, "SELECT count(*) FROM foreshadow_payoffs")?, 0);
    assert_eq!(count(&db, "SELECT count(*) FROM codex_entry_phases WHERE anchor_node_id IS NULL AND context_mode_override='hidden'")?, 1);
    assert_eq!(
        count(&db, "SELECT count(*) FROM snippets WHERE scene_id='s'")?,
        1
    );
    assert_eq!(
        result["skippedLinks"],
        json!([
            {"kind":"authorReveal","reason":"notRestored","count":1},
            {"kind":"payoffScene","reason":"notRestored","count":1},
            {"kind":"payoffs","reason":"notRestored","count":1},
            {"kind":"phaseAnchor","reason":"notRestored","count":1}
        ])
    );
    Ok(())
}

fn move_snippet(db: &Database, scene: &str) -> anyhow::Result<Value> {
    let id = uuid::Uuid::new_v4().to_string();
    let base = count(db, "SELECT version FROM snippets WHERE id='n'")?;
    crate::snippet_writes::update(
        db,
        from_value(json!({
            "projectId":PROJECT,"sessionId":"session","requestId":id,"eventUid":id,
            "snippetId":"n","sceneId":scene,"baseVersion":base,"origin":"human",
            "authorityRoute":"human-direct","caller":"human-ui",
            "controls":["runtime-policy","actor-context","typed-writer","occ","change-event","change-feed"]
        }))?,
    )
}

fn move_phase(db: &Database, scene: Value, undo: Option<&Value>) -> anyhow::Result<Value> {
    let base = count(db, "SELECT version FROM codex_entry_phases WHERE id='h'")?;
    let mut fields = json!({"phaseId":"h","baseVersion":base,"anchorNodeId":scene});
    if let Some(edit) = undo {
        fields["origin"] = json!("undo");
        fields["originalTransactionId"] = edit["maintenanceTransactionId"].clone();
        // 画面の段階の取り消しでは、main が履歴の番号を補う。
        fields["undoJournalId"] = json!(uuid::Uuid::new_v4().to_string());
    }
    crate::trash_bin::tests::link_writers::mutate_codex(db, "phase.update", fields)
}

#[test]
fn scene_undo_付け替えも取り消した後は元の開示と起点と断片に戻す() -> anyhow::Result<()> {
    let db = test_db();
    scene_sql(&db, SCENE)?;
    scene_sql(&db, "INSERT INTO tree_nodes(id,project_id,node_type) VALUES('next','default-project','scene');
        INSERT INTO events(id,project_id,reveal_scene_id) VALUES('e','default-project','s');
        INSERT INTO codex_entries(id,project_id,type) VALUES('x','default-project','lore');
        INSERT INTO codex_entry_phases(id,entry_id,label,anchor_node_id) VALUES('h','x','H','s');
        INSERT INTO snippets(id,project_id,title,content,scene_id) VALUES('n','default-project','N','{}','s');")?;
    let deleted = delete_scene(&db, "s")?;
    let base = count(&db, "SELECT version FROM events WHERE id='e'")?;
    let event = crate::agent_writes::agent_event_update_impl(
        &db,
        from_value(json!({
            "projectId":PROJECT,"sessionId":"session","surface":"manual","eventId":"e",
            "baseVersion":base,"revealSceneId":"next"
        }))?,
    )?;
    let phase = move_phase(&db, json!("next"), None)?;
    let snippet = move_snippet(&db, "next")?;
    crate::trash_bin::tests::link_writers::replay(&db, &snippet, "undo")?;
    move_phase(&db, Value::Null, Some(&phase))?;
    crate::trash_bin::tests::link_writers::replay(&db, &event, "undo")?;
    let result = replay(&db, &deleted, "undo", false)?;
    for sql in [
        "SELECT count(*) FROM events WHERE reveal_scene_id='s'",
        "SELECT count(*) FROM codex_entry_phases WHERE anchor_node_id='s'",
        "SELECT count(*) FROM snippets WHERE scene_id='s'",
    ] {
        assert_eq!(count(&db, sql)?, 1, "{sql}");
    }
    assert_eq!(result["skippedLinks"], json!([]));
    Ok(())
}
