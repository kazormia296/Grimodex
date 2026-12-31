//! 控えない紐づけは、種類と実数で知らせる。無い時は何も知らせない。

use super::*;

fn run(db: &Database, sql: &str) -> anyhow::Result<()> {
    db.with_conn(|conn| Ok(conn.execute_batch(sql)?))
}

fn deleted_and_restored(
    db: &Database,
    kind: &str,
    original: &str,
    delete: &str,
    strip_unsaved: bool,
) -> anyhow::Result<TrashBinRestoreResult> {
    deleted_and_restored_edit(db, kind, original, delete, strip_unsaved, None)
}

/// 控えを作ってから復元までの間に、控えを書き換える sql を流せる版。
fn deleted_and_restored_edit(
    db: &Database,
    kind: &str,
    original: &str,
    delete: &str,
    strip_unsaved: bool,
    edit: Option<&str>,
) -> anyhow::Result<TrashBinRestoreResult> {
    let receipt =
        db.with_conn(|c| super::super::links::capture(c, PROJECT, kind, original, "j"))?;
    run(db, delete)?;
    let mut request = serde_json::to_value(structure_payload(
        "item",
        kind,
        json!({"originalId":original,"title":"題","name":"名","category":"lore",
               "contextMode":"mentioned","body":"{}","tags":"[]"}),
    ))?;
    request["linkReceiptId"] = receipt["receiptId"].clone();
    create(db, serde_json::from_value(request)?)?;
    if strip_unsaved {
        run(
            db,
            "UPDATE trash_link_snapshots
                SET rows_json=json_remove(rows_json,'$.unsaved','$.journal_mark')",
        )?;
    }
    if let Some(sql) = edit {
        run(db, sql)?;
    }
    restore(db, restore_request("item"))
}

fn not_saved(result: &TrashBinRestoreResult) -> Vec<(String, usize)> {
    result
        .skipped_links
        .iter()
        .filter(|row| row.reason == "notSaved")
        .map(|row| (row.kind.clone(), row.count))
        .collect()
}

fn rows(rows: &[(&str, usize)]) -> Vec<(String, usize)> {
    rows.iter()
        .map(|(kind, count)| ((*kind).to_owned(), *count))
        .collect()
}

const SCENE: &str = "
    INSERT INTO tree_nodes(id,project_id,node_type) VALUES ('s','default-project','scene');
    INSERT INTO codex_entries(id,project_id,type,name) VALUES
      ('a','default-project','lore','a'),('b','default-project','lore','b');";

const SCENE_LINKS: &str = "
    INSERT INTO scene_codex_pins(scene_id,entry_id,created_at)
      VALUES ('s','a','2026-12-26'),('s','b','2026-12-26');
    INSERT INTO snippets(id,project_id,title,content,scene_id)
      VALUES ('n','default-project','n','{}','s');
    INSERT INTO chat_sessions(id,project_id,node_id) VALUES ('c','default-project','s');
    INSERT INTO content_versions(id,entity_type,entity_id,content,version_number)
      VALUES ('v','scene','s','{}',1);";

#[test]
fn 題も本文も空の場面はピンだけでもゴミ箱の記録対象になる() -> anyhow::Result<()> {
    let db = test_db();
    run(&db, SCENE)?;
    run(
        &db,
        "UPDATE tree_nodes SET title='', content='{}' WHERE id='s';
         INSERT INTO scene_codex_pins(scene_id,entry_id,created_at) VALUES ('s','a','2026-12-26');",
    )?;
    let request = json!({
        "projectId": PROJECT, "nodeId": "s", "sessionId": "session", "collectLinks": true,
        "requestId": "delete", "eventUid": "delete-event", "origin": "human",
        "authorityRoute": "human-direct", "caller": "human-ui",
        "controls": ["runtime-policy","actor-context","typed-writer","occ","change-event","change-feed"]
    });
    let deleted = crate::domain_writes::tree_node_delete_wire_with_authority(
        &db,
        serde_json::from_value(request.clone())?,
        Some(serde_json::from_value(request)?),
    )?;
    let snapshot = &deleted["sceneLinkSnapshots"][0];
    assert_eq!(snapshot["sceneId"], "s");
    let pins: i64 = db.with_conn(|conn| {
        Ok(conn.query_row(
            "SELECT json_extract(rows_json, '$.unsaved.scenePin') FROM trash_link_snapshots
             WHERE receipt_id=?1",
            [snapshot["receiptId"].as_str().expect("receipt")],
            |row| row.get(0),
        )?)
    })?;
    assert_eq!(pins, 1);
    // captureSceneDeletion は空の場面を count と unreadable で判定する。
    assert_eq!(snapshot["unreadable"], 0);
    assert_eq!(snapshot["count"], pins);
    Ok(())
}

#[test]
fn 空の場面の記録件数にラベルとピンとスニペットを含める() -> anyhow::Result<()> {
    let db = test_db();
    run(&db, SCENE)?;
    run(
        &db,
        "UPDATE tree_nodes SET title='', content='{}' WHERE id='s';
         INSERT INTO labels (id,project_id,name,color) VALUES ('l','default-project','L','#000');
         INSERT INTO tree_node_labels (node_id,label_id) VALUES ('s','l');",
    )?;
    let capture = || db.with_conn(|c| super::super::links::capture(c, PROJECT, "scene", "s", "j"));
    assert_eq!(capture()?["count"], 1);
    run(&db, SCENE_LINKS)?;
    assert_eq!(capture()?["count"], 4);
    Ok(())
}

#[test]
fn 場面の控えない紐づけは種類と実数で知らせる() -> anyhow::Result<()> {
    let db = test_db();
    run(&db, SCENE)?;
    run(&db, SCENE_LINKS)?;
    let result = deleted_and_restored(
        &db,
        "scene",
        "s",
        "DELETE FROM tree_nodes WHERE id='s'",
        false,
    )?;
    assert_eq!(not_saved(&result), rows(&[("chatSession", 1)]));
    assert_eq!(db.execute(
        "SELECT version_number FROM content_versions WHERE entity_type='scene' AND entity_id=?1",
        &[json!(result.new_id)], "get",
    )?[0]["version_number"], 1);
    assert!(!result.skipped_links.iter().any(|row| row.kind == "scenePin"));
    assert!(result.broken_links.is_empty(), "{:?}", result.broken_links);
    Ok(())
}

#[test]
fn 紐づけの無い場面は何も知らせない() -> anyhow::Result<()> {
    let db = test_db();
    run(&db, SCENE)?;
    let result = deleted_and_restored(
        &db,
        "scene",
        "s",
        "DELETE FROM tree_nodes WHERE id='s'",
        false,
    )?;
    assert!(result.skipped_links.is_empty());
    assert!(result.broken_links.is_empty(), "{:?}", result.broken_links);
    Ok(())
}

const SCENE_EVENTS_SETUP: &str = "INSERT INTO events(id,project_id,title,ordinal) VALUES
           ('e1','default-project','A','a1'),('e2','default-project','B','a2'),('e3','default-project','C','a3');
         INSERT INTO scene_events(scene_id,event_id,kind) VALUES ('s','e1','draw'),('s','e2','touch'),('s','e3','unclassified');";

fn event_kinds(db: &Database) -> anyhow::Result<Vec<(String, String)>> {
    db.with_conn(|conn| {
        let mut statement = conn.prepare("SELECT event_id,kind FROM scene_events ORDER BY event_id")?;
        let rows = statement
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
            .collect::<Result<Vec<(String, String)>, _>>()?;
        Ok(rows)
    })
}

fn expected_kinds(rows: &[(&str, &str)]) -> Vec<(String, String)> {
    rows.iter()
        .map(|(event, kind)| ((*event).to_owned(), (*kind).to_owned()))
        .collect()
}

#[test]
fn 場面と出来事の結びは三つの種類を保って戻す() -> anyhow::Result<()> {
    let db = test_db();
    run(&db, SCENE)?;
    run(&db, SCENE_EVENTS_SETUP)?;
    let result = deleted_and_restored(
        &db,
        "scene",
        "s",
        "DELETE FROM tree_nodes WHERE id='s'",
        false,
    )?;
    assert!(result.skipped_links.is_empty());
    assert_eq!(
        event_kinds(&db)?,
        expected_kinds(&[("e1", "draw"), ("e2", "touch"), ("e3", "unclassified")])
    );
    Ok(())
}

#[test]
fn 種類の無い古い控えの結びは未分類で戻す() -> anyhow::Result<()> {
    let db = test_db();
    run(&db, SCENE)?;
    run(&db, SCENE_EVENTS_SETUP)?;
    let result = deleted_and_restored_edit(
        &db,
        "scene",
        "s",
        "DELETE FROM tree_nodes WHERE id='s'",
        false,
        Some("UPDATE trash_link_snapshots
                SET rows_json=json_remove(rows_json,'$.rows.sceneEvent[0].kind','$.rows.sceneEvent[1].kind','$.rows.sceneEvent[2].kind')"),
    )?;
    assert!(result.skipped_links.is_empty());
    assert_eq!(
        event_kinds(&db)?,
        expected_kinds(&[("e1", "unclassified"), ("e2", "unclassified"), ("e3", "unclassified")])
    );
    Ok(())
}

#[test]
fn 知らない種類の結びは戻さず読めない件数として知らせる() -> anyhow::Result<()> {
    let db = test_db();
    run(&db, SCENE)?;
    run(&db, SCENE_EVENTS_SETUP)?;
    let result = deleted_and_restored_edit(
        &db,
        "scene",
        "s",
        "DELETE FROM tree_nodes WHERE id='s'",
        false,
        Some("UPDATE trash_link_snapshots
                SET rows_json=json_set(rows_json,'$.rows.sceneEvent[0].kind','x')"),
    )?;
    assert_eq!(
        serde_json::to_value(&result)?["skippedLinks"],
        json!([{"kind":"sceneEvent","reason":"unreadable","count":1}])
    );
    assert_eq!(
        event_kinds(&db)?,
        expected_kinds(&[("e2", "touch"), ("e3", "unclassified")])
    );
    Ok(())
}

#[test]
fn 出来事の無い結びは戻さず件数だけ知らせ残りは種類を保つ() -> anyhow::Result<()> {
    let db = test_db();
    run(&db, SCENE)?;
    run(&db, SCENE_EVENTS_SETUP)?;
    let result = deleted_and_restored(
        &db,
        "scene",
        "s",
        "DELETE FROM tree_nodes WHERE id='s'; DELETE FROM events WHERE id='e3'",
        false,
    )?;
    assert_eq!(
        serde_json::to_value(&result)?["skippedLinks"],
        json!([{"kind":"sceneEvent","reason":"missing","count":1}])
    );
    assert_eq!(
        event_kinds(&db)?,
        expected_kinds(&[("e1", "draw"), ("e2", "touch")])
    );
    Ok(())
}

#[test]
fn 件数を持たない控えは紐づけを保存していないと知らせる() -> anyhow::Result<()> {
    let db = test_db();
    run(&db, SCENE)?;
    run(&db, SCENE_LINKS)?;
    let result = deleted_and_restored(
        &db,
        "scene",
        "s",
        "DELETE FROM tree_nodes WHERE id='s'",
        true,
    )?;
    assert!(not_saved(&result).is_empty());
    assert_eq!(result.broken_links, ["linksNotSaved"]);
    Ok(())
}

#[test]
fn 項目の参照は空の欄に復元し件数に含めない() -> anyhow::Result<()> {
    let db = test_db();
    run(&db, SCENE)?;
    run(
        &db,
        "UPDATE tree_nodes SET pov_character_id='a', location_id='a' WHERE id='s';
         UPDATE codex_entries SET parent_id='a' WHERE id='b';
         INSERT INTO events(id,project_id,title,ordinal,primary_codex_id) VALUES
           ('e1','default-project','1','a0','a'),('e2','default-project','2','a1','a');
         UPDATE events SET location_codex_id='a' WHERE id='e1';",
    )?;
    let result = deleted_and_restored(
        &db,
        "codex-entry",
        "a",
        "DELETE FROM codex_entries WHERE id='a'",
        false,
    )?;
    assert!(
        result.skipped_links.is_empty(),
        "{:?}",
        result.skipped_links
    );
    for (sql, expected) in [
        (
            "SELECT count(*) FROM tree_nodes WHERE pov_character_id=?1 AND location_id=?1",
            1,
        ),
        ("SELECT count(*) FROM codex_entries WHERE parent_id=?1", 1),
        ("SELECT count(*) FROM events WHERE primary_codex_id=?1", 2),
        ("SELECT count(*) FROM events WHERE location_codex_id=?1", 1),
    ] {
        assert_eq!(
            db.execute(sql, &[json!(result.new_id)], "get")?[0]["count(*)"],
            expected
        );
    }
    Ok(())
}

#[test]
fn 伏線の持ち物は削除の履歴の件数で知らせる() -> anyhow::Result<()> {
    for (setups, journal) in [(2, true), (0, true), (0, false)] {
        let db = test_db();
        run(
            &db,
            "INSERT INTO tree_nodes(id,project_id,node_type) VALUES ('s','default-project','scene');
             INSERT INTO foreshadows(id,project_id,title,intent,created_at,updated_at)
               VALUES ('f','default-project','伏線','狙い',0,0);",
        )?;
        for index in 0..setups {
            run(
                &db,
                &format!(
                    "INSERT INTO foreshadow_setups(id,foreshadow_id,scene_id,from_pos,to_pos,kind,semantic_key,created_at,updated_at)
                       VALUES ('u{index}','f','s',{index},{index}+1,'designated_existing','key{index}',0,0)"
                ),
            )?;
        }
        if journal {
            crate::foreshadow::delete(
                &db,
                crate::foreshadow::ForeshadowDeletePayload {
                    id: "f".into(),
                    project_id: PROJECT.into(),
                    base_version: 0,
                    context: Default::default(),
                },
            )?;
        } else {
            run(&db, "DELETE FROM foreshadows WHERE id='f'")?;
        }
        create(
            &db,
            structure_payload(
                "item",
                "foreshadow",
                json!({"originalId":"f","projectId":PROJECT,"title":"伏線","intent":"狙い"}),
            ),
        )?;
        let result = restore(&db, restore_request("item"))?;
        let expected: &[(&str, usize)] = if setups > 0 { &[("setups", 2)] } else { &[] };
        assert_eq!(not_saved(&result), rows(expected), "{setups} {journal}");
        let broken: &[&str] = if journal { &[] } else { &["linksNotSaved"] };
        assert_eq!(result.broken_links, broken, "{setups} {journal}");
    }
    Ok(())
}

const BOARD: &str = "
    INSERT INTO map_boards(id,project_id) VALUES('board','default-project');
    INSERT INTO map_node_positions(id,board_id,node_ref_type,tree_node_id,x,y,pinned,z_index,created_at,updated_at)
      VALUES('pos','board','scene','s',-1.5,2.25,1,7,'p1','p2');
    INSERT INTO map_node_positions(id,board_id,node_ref_type,codex_entry_id,x,y)
      VALUES('peer','board','codex','a',0,0);
    INSERT INTO map_edges(id,board_id,from_position_id,to_position_id,forward_label,backward_label,
                          labels,style,color,direction,created_at,updated_at)
      VALUES('edge','board','peer','pos','前','後','[1]','dotted','#123456','bidirectional','e1','e2');";

fn record_map_peer(db: &Database) -> anyhow::Result<()> {
    let receipt = db.with_conn(|c| super::super::links::capture(c, PROJECT, "codex-entry", "a", "j"))?;
    run(db, "DELETE FROM codex_entries WHERE id='a'")?;
    let mut entry = structure_payload("entry", "codex-entry", json!({
        "originalId":"a","name":"名","category":"lore","contextMode":"mentioned"
    }));
    entry.link_receipt_id = receipt["receiptId"].as_str().map(str::to_owned);
    create(db, entry)?;
    Ok(())
}

fn undo_node(
    db: &Database,
    deleted: &Value,
    id: &str,
    kind: &str,
    parent: Option<&str>,
    order: &str,
) -> anyhow::Result<Value> {
    let receipt = deleted["sceneLinkSnapshots"].as_array().expect("snapshots")
        .iter().find(|row| row["sceneId"] == id).map(|row| &row["receiptId"]);
    let request = json!({
        "id":id, "nodeType":kind, "parentId":parent, "title":"場面", "sortOrder":order, "projectId":PROJECT,
        "requestId":format!("undo:{id}"), "sessionId":"session", "eventUid":format!("undo-event:{id}"), "origin":"undo",
        "originalTransactionId":deleted["maintenanceTransactionId"], "undoJournalId":deleted["undoJournalId"],
        "authorityRoute":"history-replay", "caller":"history-controller",
        "controls":["original-transaction","journal-lineage","typed-writer","occ","change-event","change-feed"],
        "linkReceiptId":receipt
    });
    crate::domain_writes::tree_node_create_wire_with_authority(
        db, serde_json::from_value(request.clone())?, Some(serde_json::from_value(request)?),
    )
}

fn undo_scene(db: &Database, deleted: &Value) -> anyhow::Result<()> {
    let undone = undo_node(db, deleted, "s", "scene", None, "a0")?;
    assert_eq!(undone["skippedLinks"], json!([]));
    Ok(())
}

const VERSIONS: &str = "
    INSERT INTO content_versions(id,entity_type,entity_id,version_number,content,snapshot_type,created_at) VALUES
      ('early','scene','s',2,'{}','auto','v1'),('later','scene','s',9,'[]','manual','v2'),
      ('protected','scene','s',10,'legacy','manual','v3'),('body','scene','s',11,'body','auto','v4');
    INSERT INTO project_snapshots(id,project_id,name) VALUES('snapshot','default-project','snapshot');
    INSERT INTO project_snapshot_entries VALUES('snapshot','protected');
    INSERT INTO project_snapshot_tree_nodes(snapshot_id,node_id,node_type,title,sort_order,body_version_id)
      VALUES('snapshot','s','scene','場面','a0','body');";

fn scalar(db: &Database, sql: &str) -> anyhow::Result<i64> {
    db.with_conn(|c| Ok(c.query_row(sql, [], |row| row.get(0))?))
}

fn stage_scene(db: &Database) -> anyhow::Result<Value> {
    stage_tree(db, "s", true)
}

fn stage_tree(db: &Database, root: &str, record: bool) -> anyhow::Result<Value> {
    let request = json!({
        "projectId": PROJECT, "nodeId": root, "sessionId": "session", "collectLinks": true,
        "requestId": format!("delete:{root}"), "eventUid": format!("delete-event:{root}"), "origin": "human",
        "authorityRoute": "human-direct", "caller": "human-ui",
        "controls": ["runtime-policy","actor-context","typed-writer","occ","change-event","change-feed"]
    });
    let deleted = crate::domain_writes::tree_node_delete_wire_with_authority(
        db,
        serde_json::from_value(request.clone())?,
        Some(serde_json::from_value(request)?),
    )?;
    if record {
        for receipt in deleted["sceneLinkSnapshots"].as_array().expect("snapshots") {
            let scene = receipt["sceneId"].as_str().expect("scene");
            let item_id = if scene == root { "item" } else { scene };
            let mut item = structure_payload(item_id, "scene", json!({"originalId":scene,"title":"場面","body":"{}"}));
            item.link_receipt_id = receipt["receiptId"].as_str().map(str::to_owned);
            create(db, item)?;
        }
    }
    Ok(deleted)
}

#[test]
fn 版番号とマップの全列を保ち復元を再送しても増えない() -> anyhow::Result<()> {
    let db = test_db();
    for sql in [SCENE, VERSIONS, BOARD] {
        run(&db, sql)?;
    }
    stage_scene(&db)?;
    for (table, kind) in [
        ("map_node_positions", "mapPosition"),
        ("map_edges", "mapEdge"),
        ("content_versions", "versions"),
    ] {
        let missing = scalar(&db, &format!(
            "SELECT count(*) FROM pragma_table_info('{table}') c, trash_link_snapshots s
             WHERE json_type(s.rows_json,'$.rows.{kind}[0].' || c.name) IS NULL"
        ))?;
        assert_eq!(missing, 0, "{table}");
    }
    let result = restore(&db, restore_request("item"))?;
    assert_eq!(restore(&db, restore_request("item"))?, result);
    assert!(result.skipped_links.is_empty(), "{:?}", result.skipped_links);
    let versions = db.execute(
        "SELECT version_number,content,snapshot_type,created_at FROM content_versions
          WHERE entity_type='scene' AND entity_id=?1 ORDER BY version_number",
        &[json!(result.new_id)], "all",
    )?;
    assert_eq!(json!(versions), json!([
        {"version_number":2,"content":"{}","snapshot_type":"auto","created_at":"v1"},
        {"version_number":9,"content":"[]","snapshot_type":"manual","created_at":"v2"}
    ]));
    let edges = db.execute(
        "SELECT p.x,p.y,p.pinned,p.z_index,p.created_at,p.updated_at,e.forward_label,e.backward_label,
                e.labels,e.style,e.color,e.direction,e.created_at AS ec,e.updated_at AS eu
           FROM map_node_positions p JOIN map_edges e ON e.to_position_id=p.id AND e.board_id=p.board_id
          WHERE p.tree_node_id=?1 AND p.node_ref_type='scene' AND p.board_id='board' AND e.from_position_id='peer'",
        &[json!(result.new_id)], "all",
    )?;
    assert_eq!(json!(edges), json!([{
        "x":-1.5,"y":2.25,"pinned":1,"z_index":7,"created_at":"p1","updated_at":"p2",
        "forward_label":"前","backward_label":"後","labels":"[1]","style":"dotted",
        "color":"#123456","direction":"bidirectional","ec":"e1","eu":"e2"
    }]));
    assert_eq!(scalar(&db, "SELECT count(*) FROM map_node_positions")?, 2);
    assert_eq!(scalar(&db, "SELECT count(*) FROM map_edges")?, 1);
    let next = crate::revision_writes::create_revision(
        &db,
        serde_json::from_value(json!({
            "entityType":"scene", "entityId":result.new_id, "projectId":PROJECT,
            "content":"[1]", "snapshotType":"auto"
        }))?,
    )?;
    assert_eq!(next.version_number, 10);
    Ok(())
}

#[test]
fn 作品の新旧スナップショットが保護する版は控えず元の番号にだけ残す() -> anyhow::Result<()> {
    let db = test_db();
    run(&db, SCENE)?;
    run(&db, VERSIONS)?;
    stage_scene(&db)?;
    assert_eq!(scalar(&db, "SELECT count(*) FROM trash_link_snapshots s,json_each(s.rows_json,'$.rows.versions') v
        WHERE v.value->>'id' IN ('early','later')")?, 2);
    assert_eq!(scalar(&db, "SELECT count(*) FROM trash_link_snapshots s,json_each(s.rows_json,'$.rows.versions') v
        WHERE v.value->>'id' IN ('protected','body')")?, 0);
    restore(&db, restore_request("item"))?;
    assert_eq!(scalar(&db, "SELECT count(*) FROM content_versions WHERE entity_id='s' AND
        ((id='protected' AND version_number=10 AND content='legacy') OR (id='body' AND version_number=11 AND content='body'))")?, 2);
    assert_eq!(scalar(&db, "SELECT count(*) FROM content_versions")?, 4);
    Ok(())
}

#[test]
fn 手動版と自動版を新しい順に二ミビバイトまで控え総数と復元数を知らせる() -> anyhow::Result<()> {
    let db = test_db();
    run(&db, SCENE)?;
    run(&db, VERSIONS)?;
    run(&db, "UPDATE content_versions SET content=printf('%.*c',1048576,'x') WHERE id='later';
        UPDATE content_versions SET content=printf('%.*c',1048576,'y') WHERE id='early';
        INSERT INTO content_versions(id,entity_type,entity_id,version_number,content,snapshot_type)
        VALUES('over','scene','s',1,'古い','manual')")?;
    stage_scene(&db)?;
    assert_eq!(scalar(&db, "SELECT count(*) FROM trash_link_snapshots s,json_each(s.rows_json,'$.rows.versions') v")?, 2);
    let result = restore(&db, restore_request("item"))?;
    assert_eq!(serde_json::to_value(&result.skipped_links)?, json!([{
        "kind":"versions","reason":"limit","count":1,"versionCounts":{"total":3,"restored":2}
    }]));
    assert_eq!(restore(&db, restore_request("item"))?, result);
    assert_eq!(scalar(&db, "SELECT count(*) FROM content_versions WHERE entity_id<>'s' AND version_number IN (2,9)")?, 2);
    assert_eq!(scalar(&db, "SELECT count(*) FROM content_versions WHERE version_number=1")?, 0);
    Ok(())
}

#[test]
fn 一版で上限を超える時もバイトで判定し零件と知らせる() -> anyhow::Result<()> {
    let db = test_db();
    run(&db, SCENE)?;
    run(&db, "INSERT INTO content_versions(entity_type,entity_id,version_number,content)
              VALUES('scene','s',1,printf('%.*c',700000,'文'))")?;
    let deleted = stage_scene(&db)?;
    assert!(deleted["sceneLinkSnapshots"][0]["count"].as_u64().unwrap_or_default() > 0);
    let result = restore(&db, restore_request("item"))?;
    assert_eq!(serde_json::to_value(result.skipped_links)?, json!([{
        "kind":"versions","reason":"limit","count":1,"versionCounts":{"total":1,"restored":0}
    }]));
    assert_eq!(scalar(&db, "SELECT count(*) FROM content_versions")?, 0);
    Ok(())
}

#[test]
fn ボードと辺の片端が消えた時は戻せない分だけを知らせる() -> anyhow::Result<()> {
    for (edit, positions, reason) in [
        ("DELETE FROM map_boards", 0, "missing"),
        ("DELETE FROM map_node_positions WHERE id='peer'", 1, "missing"),
        ("UPDATE map_node_positions SET codex_entry_id='b' WHERE id='peer'", 1, "mismatch"),
        ("INSERT INTO tree_nodes(id,project_id,node_type) VALUES('a','default-project','scene'); UPDATE map_node_positions SET node_ref_type='scene',codex_entry_id=NULL,tree_node_id='a' WHERE id='peer'", 1, "mismatch"),
        ("INSERT INTO projects(id,title) VALUES('other','別'); UPDATE map_boards SET project_id='other'", 0, "mismatch"),
        ("INSERT INTO projects(id,title) VALUES('other','別'); UPDATE codex_entries SET project_id='other' WHERE id='a'", 1, "mismatch"),
    ] {
        let db = test_db();
        run(&db, SCENE)?;
        run(&db, BOARD)?;
        stage_scene(&db)?;
        run(&db, edit)?;
        let result = restore(&db, restore_request("item"))?;
        let mut expected = vec![json!({"kind":"mapEdge","reason":reason,"count":1})];
        if positions == 0 {
            expected.push(json!({"kind":"mapPosition","reason":reason,"count":1}));
        }
        assert_eq!(result.skipped_links.len(), expected.len(), "{edit}");
        for notice in expected {
            assert!(result.skipped_links.iter().any(|s| json!(s) == notice), "{edit}: {:?}", result.skipped_links);
        }
        let own = db.execute(
            "SELECT count(*) AS n FROM map_node_positions WHERE tree_node_id=?1",
            &[json!(result.new_id)],
            "get",
        )?;
        assert_eq!(own[0]["n"], positions, "{edit}");
        assert_eq!(scalar(&db, "SELECT count(*) FROM map_edges")?, 0);
    }
    Ok(())
}

#[test]
fn 項目とスニペットの位置も辺の向きを保って戻す() -> anyhow::Result<()> {
    for (kind, id, column, delete) in [
        ("codex-entry", "a", "codex_entry_id", "DELETE FROM codex_entries WHERE id='a'"),
        ("snippet", "n", "snippet_id", "DELETE FROM snippets WHERE id='n'"),
    ] {
        let db = test_db();
        run(&db, SCENE)?;
        run(&db, BOARD)?;
        if kind == "snippet" {
            run(&db, "INSERT INTO snippets(id,project_id) VALUES('n','default-project');
                UPDATE map_node_positions SET node_ref_type='snippet',codex_entry_id=NULL,snippet_id='n' WHERE id='peer'")?;
        }
        let result = deleted_and_restored(&db, kind, id, delete, false)?;
        assert!(result.skipped_links.is_empty(), "{:?}", result.skipped_links);
        assert_eq!(db.execute(&format!("SELECT e.to_position_id FROM map_node_positions p
            JOIN map_edges e ON e.from_position_id=p.id WHERE p.{column}=?1"), &[json!(result.new_id)], "get")?[0]["to_position_id"], "pos");
    }
    Ok(())
}

#[test]
fn 取り消しで元の番号に位置と辺と版を戻し記録からの写しとも衝突しない() -> anyhow::Result<()> {
    let db = test_db();
    for sql in [SCENE, VERSIONS, BOARD] {
        run(&db, sql)?;
    }
    let deleted = stage_scene(&db)?;
    undo_scene(&db, &deleted)?;
    assert_eq!(scalar(&db, "SELECT count(*) FROM content_versions WHERE entity_id='s' AND id IN ('early','later','protected','body')")?, 4);
    assert_eq!(scalar(&db, "SELECT count(*) FROM map_edges WHERE id='edge' AND to_position_id='pos'")?, 1);
    let copy = restore(&db, restore_request("item"))?;
    assert!(copy.skipped_links.is_empty());
    assert_eq!(scalar(&db, "SELECT count(*) FROM map_edges")?, 2);
    assert_eq!(scalar(&db, "SELECT count(*) FROM content_versions")?, 6);
    Ok(())
}

#[test]
fn 版の書込み失敗では本体と位置と辺も巻き戻し控えを残す() -> anyhow::Result<()> {
    let db = test_db();
    for sql in [SCENE, BOARD, VERSIONS] {
        run(&db, sql)?;
    }
    stage_scene(&db)?;
    run(&db, "CREATE TRIGGER stop_versions BEFORE INSERT ON content_versions
        BEGIN SELECT RAISE(ABORT,'version error'); END;")?;
    let error = restore(&db, restore_request("item")).expect_err("version error");
    assert!(format!("{error:#}").contains("version error"));
    for table in ["tree_nodes", "map_edges", "trash_restored_ids"] {
        assert_eq!(scalar(&db, &format!("SELECT count(*) FROM {table}"))?, 0);
    }
    assert_eq!(scalar(&db, "SELECT count(*) FROM map_node_positions")?, 1);
    assert_eq!(scalar(&db, "SELECT count(*) FROM trash_link_snapshots")?, 1);
    assert_eq!(scalar(&db, "SELECT count(*) FROM trash_items")?, 1);
    Ok(())
}

#[test]
fn 既にある版と位置を上書きせずその位置へ辺を流用しない() -> anyhow::Result<()> {
    let db = test_db();
    for sql in [SCENE, BOARD, VERSIONS] {
        run(&db, sql)?;
    }
    stage_scene(&db)?;
    run(&db, "CREATE TRIGGER occupied AFTER INSERT ON tree_nodes BEGIN
        INSERT INTO map_node_positions(id,board_id,node_ref_type,tree_node_id,x,y)
          VALUES('taken','board','scene',NEW.id,55,66);
        INSERT INTO content_versions(entity_type,entity_id,version_number,content)
          VALUES('scene',NEW.id,9,'existing'); END;")?;
    let result = restore(&db, restore_request("item"))?;
    for kind in ["versions", "mapPosition", "mapEdge"] {
        assert!(result.skipped_links.iter().any(|s| s.kind == kind && s.count == 1 && s.reason == "occupied"));
    }
    assert_eq!(scalar(&db, "SELECT count(*) FROM map_node_positions WHERE x=55 AND y=66")?, 1);
    assert_eq!(scalar(&db, "SELECT count(*) FROM map_edges")?, 0);
    assert_eq!(scalar(&db, "SELECT count(*) FROM content_versions WHERE version_number=9 AND content='existing'")?, 1);
    Ok(())
}

#[test]
fn 位置と辺と版が件数だけの古い控えは未保存のまま知らせる() -> anyhow::Result<()> {
    let db = test_db();
    run(&db, SCENE)?;
    let result = deleted_and_restored_edit(
        &db, "scene", "s", "DELETE FROM tree_nodes WHERE id='s'", false,
        Some("UPDATE trash_link_snapshots SET rows_json=json_set(rows_json,'$.unsaved',
              json_object('mapPosition',1,'mapEdge',2,'versions',3))"),
    )?;
    assert_eq!(not_saved(&result), rows(&[("mapEdge", 2), ("mapPosition", 1), ("versions", 3)]));
    Ok(())
}

#[test]
fn 辺の両側を削除してどちらから復元しても両方の位置が戻ってから結ぶ() -> anyhow::Result<()> {
    for scene_first in [false, true] {
        let db = test_db();
        run(&db, SCENE)?;
        run(&db, BOARD)?;
        stage_scene(&db)?;
        record_map_peer(&db)?;
        let (first, second) = if scene_first { ("item", "entry") } else { ("entry", "item") };
        let result = restore(&db, restore_request(first))?;
        if scene_first {
            assert_eq!(json!(result.skipped_links), json!([{"kind":"mapEdge","reason":"pending","count":1}]));
        } else {
            assert!(result.skipped_links.is_empty());
        }
        assert_eq!(scalar(&db, "SELECT count(*) FROM map_edges")?, 0);
        let result = restore(&db, restore_request(second))?;
        assert!(result.skipped_links.is_empty(), "{:?}", result.skipped_links);
        assert_eq!(scalar(&db, "SELECT count(*) FROM map_edges e
            JOIN map_node_positions f ON f.id=e.from_position_id JOIN map_node_positions t ON t.id=e.to_position_id
            WHERE f.codex_entry_id IS NOT NULL AND t.tree_node_id IS NOT NULL")?, 1);
        assert_eq!(scalar(&db, "SELECT count(*) FROM trash_pending_links")?, 0);
    }
    Ok(())
}

#[test]
fn 辺を保留した後で先に戻した場面を再び削除しても現在の位置を結ぶ() -> anyhow::Result<()> {
    let db = test_db();
    run(&db, SCENE)?;
    run(&db, BOARD)?;
    stage_scene(&db)?;
    record_map_peer(&db)?;
    let first = restore(&db, restore_request("item"))?;
    let receipt = db.with_conn(|c| {
        let receipt = super::super::links::capture(c, PROJECT, "scene", &first.new_id, "again")?;
        c.execute("DELETE FROM tree_nodes WHERE id=?1", [&first.new_id])?;
        Ok(receipt)
    })?;
    let mut scene = structure_payload("again", "scene", json!({
        "originalId":first.new_id,"title":"場面","body":"{}"
    }));
    scene.link_receipt_id = receipt["receiptId"].as_str().map(str::to_owned);
    create(&db, scene)?;
    let second = restore(&db, restore_request("again"))?;
    let peer = restore(&db, restore_request("entry"))?;
    assert!(peer.skipped_links.is_empty(), "{:?}", peer.skipped_links);
    let edge = db.execute(
        "SELECT count(*) AS n FROM map_edges e
         JOIN map_node_positions f ON f.id=e.from_position_id
         JOIN map_node_positions t ON t.id=e.to_position_id
         WHERE t.tree_node_id=?1 AND f.codex_entry_id=?2",
        &[json!(second.new_id), json!(peer.new_id)], "get",
    )?;
    assert_eq!(edge[0]["n"], 1);
    Ok(())
}

#[test]
fn 取り消しでも先に復元された相手の位置に辺を戻す() -> anyhow::Result<()> {
    let db = test_db();
    run(&db, SCENE)?;
    run(&db, BOARD)?;
    let deleted = stage_scene(&db)?;
    record_map_peer(&db)?;
    let entry = restore(&db, restore_request("entry"))?;
    undo_scene(&db, &deleted)?;
    let edge = db.execute(
        "SELECT e.to_position_id FROM map_edges e JOIN map_node_positions p ON p.id=e.from_position_id
         WHERE p.codex_entry_id=?1 AND e.id='edge'",
        &[json!(entry.new_id)], "get",
    )?;
    assert_eq!(edge[0]["to_position_id"], "pos");
    Ok(())
}

const CHAPTER_MAP: &str = "
    INSERT INTO tree_nodes(id,project_id,node_type,parent_id,sort_order) VALUES
      ('chapter','default-project','folder',NULL,'a0'),
      ('a','default-project','scene','chapter','a0'),('b','default-project','scene','chapter','a1');
    INSERT INTO map_boards(id,project_id) VALUES('board','default-project');
    INSERT INTO map_node_positions(id,board_id,node_ref_type,tree_node_id,x,y) VALUES
      ('pa','board','scene','a',0,0),('pb','board','scene','b',1,1);
    INSERT INTO map_edges(id,board_id,from_position_id,to_position_id) VALUES('edge','board','pa','pb');";

fn undo_chapter(db: &Database, record: bool) -> anyhow::Result<Value> {
    run(db, CHAPTER_MAP)?;
    let deleted = stage_tree(db, "chapter", record)?;
    undo_node(db, &deleted, "chapter", "folder", None, "a0")?;
    let a = undo_node(db, &deleted, "a", "scene", Some("chapter"), "a0")?;
    let b = undo_node(db, &deleted, "b", "scene", Some("chapter"), "a1")?;
    Ok(json!([a["skippedLinks"], b["skippedLinks"]]))
}

#[test]
fn 章の二つの場面を結ぶ線は取り消しで一度だけ戻り保留も知らせも残さない() -> anyhow::Result<()> {
    for record in [false, true] {
        let db = test_db();
        let notices = undo_chapter(&db, record)?;
        assert_eq!(scalar(&db, "SELECT count(*) FROM map_edges")?, 1);
        assert_eq!(scalar(&db, "SELECT count(*) FROM trash_pending_links")?, 0);
        assert_eq!(notices, json!([[], []]));
    }
    Ok(())
}

#[test]
fn 章の取り消し後に片方を再削除して復元しても線は一本() -> anyhow::Result<()> {
    let db = test_db();
    undo_chapter(&db, true)?;
    stage_tree(&db, "b", true)?;
    let restored = restore(&db, restore_request("item"))?;
    assert_eq!(scalar(&db, "SELECT count(*) FROM map_edges")?, 1);
    assert_eq!(db.execute(
        "SELECT p.tree_node_id FROM map_edges e JOIN map_node_positions p ON p.id=e.to_position_id
          WHERE e.board_id='board' AND e.from_position_id='pa'", &[], "get",
    )?[0]["tree_node_id"], restored.new_id);
    assert!(restored.skipped_links.is_empty(), "{:?}", restored.skipped_links);
    Ok(())
}

#[test]
fn 同じ章の二つの場面を順に復元しても線を戻せないと知らせない() -> anyhow::Result<()> {
    for (first, second) in [("a", "b"), ("b", "a")] {
        let db = test_db();
        run(&db, CHAPTER_MAP)?;
        stage_tree(&db, "chapter", true)?;
        let waiting = restore(&db, restore_request(first))?;
        assert_eq!(json!(waiting.skipped_links), json!([{"kind":"mapEdge","reason":"pending","count":1}]));
        let restored = restore(&db, restore_request(second))?;
        assert_eq!(scalar(&db, "SELECT count(*) FROM map_edges")?, 1);
        assert_eq!(scalar(&db, "SELECT count(*) FROM trash_pending_links")?, 0);
        assert!(restored.skipped_links.is_empty(), "{:?}", restored.skipped_links);
    }
    Ok(())
}

#[test]
fn 同じ両端を結ぶ複数の線は復元でも取り消しでも全部戻る() -> anyhow::Result<()> {
    for undo in [false, true] {
        let db = test_db();
        run(&db, CHAPTER_MAP)?;
        run(&db, "INSERT INTO map_edges(id,board_id,from_position_id,to_position_id) VALUES
            ('second','board','pa','pb'),('reverse','board','pb','pa')")?;
        let deleted = stage_tree(&db, "a", !undo)?;
        let notices = if undo {
            undo_node(&db, &deleted, "a", "scene", Some("chapter"), "a0")?["skippedLinks"].clone()
        } else {
            json!(restore(&db, restore_request("item"))?.skipped_links)
        };
        assert_eq!(scalar(&db, "SELECT count(*) FROM map_edges WHERE to_position_id='pb'")?, 2);
        assert_eq!(scalar(&db, "SELECT count(*) FROM map_edges WHERE from_position_id='pb'")?, 1);
        assert_eq!(notices, json!([]));
    }
    Ok(())
}

#[test]
fn 同じ両端に別の線があっても向きによらずその線を保ち元の線も戻す() -> anyhow::Result<()> {
    for ends in ["'peer',NEW.id", "NEW.id,'peer'"] {
        let db = test_db();
        run(&db, SCENE)?;
        run(&db, BOARD)?;
        stage_scene(&db)?;
        run(&db, &format!("CREATE TRIGGER occupied AFTER INSERT ON map_node_positions BEGIN
            INSERT INTO map_edges(id,board_id,from_position_id,to_position_id,forward_label)
              VALUES('current',NEW.board_id,{ends},'指定済み'); END;"))?;
        let result = restore(&db, restore_request("item"))?;
        assert_eq!(scalar(&db, "SELECT count(*) FROM map_edges")?, 2);
        assert_eq!(scalar(&db, "SELECT count(*) FROM map_edges WHERE id='current' AND forward_label='指定済み'")?, 1);
        assert!(result.skipped_links.is_empty(), "{:?}", result.skipped_links);
    }
    Ok(())
}

#[test]
fn 取り消しで別に削除した場面への線は相手がゴミ箱にある時だけ保留する() -> anyhow::Result<()> {
    for record in [false, true] {
        let db = test_db();
        run(&db, CHAPTER_MAP)?;
        let deleted = stage_tree(&db, "a", false)?;
        stage_tree(&db, "b", record)?;
        let undone = undo_node(&db, &deleted, "a", "scene", Some("chapter"), "a0")?;
        if !record {
            assert_eq!(scalar(&db, "SELECT count(*) FROM trash_pending_links")?, 0);
            assert_eq!(undone["skippedLinks"], json!([{"kind":"mapEdge","reason":"missing","count":1}]));
            continue;
        }
        assert_eq!(scalar(&db, "SELECT count(*) FROM map_edges")?, 0);
        assert_eq!(scalar(&db, "SELECT count(*) FROM trash_pending_links")?, 1);
        assert_eq!(undone["skippedLinks"], json!([]));
        let peer = restore(&db, restore_request("item"))?;
        assert_eq!(scalar(&db, "SELECT count(*) FROM map_edges")?, 1);
        assert_eq!(scalar(&db, "SELECT count(*) FROM trash_pending_links")?, 0);
        assert!(peer.skipped_links.is_empty(), "{:?}", peer.skipped_links);
    }
    Ok(())
}

#[test]
fn 取り消しで新しい写しを結んでも先の写しが待つ線は保留する() -> anyhow::Result<()> {
    let db = test_db();
    run(&db, CHAPTER_MAP)?;
    let deleted = stage_tree(&db, "chapter", true)?;
    let copy = restore(&db, restore_request("a"))?;
    let again = stage_tree(&db, &copy.new_id, true)?;
    undo_node(&db, &again, &copy.new_id, "scene", None, "a0")?;
    restore(&db, restore_request("item"))?;
    undo_node(&db, &deleted, "chapter", "folder", None, "a0")?;
    undo_node(&db, &deleted, "b", "scene", Some("chapter"), "a1")?;
    assert_eq!(scalar(&db, "SELECT count(*) FROM trash_pending_links")?, 1);
    let peer = restore(&db, restore_request("b"))?;
    let edge = db.execute(
        "SELECT count(*) AS n FROM map_edges e
         JOIN map_node_positions f ON f.id=e.from_position_id
         JOIN map_node_positions t ON t.id=e.to_position_id
         WHERE f.tree_node_id=?1 AND t.tree_node_id=?2",
        &[json!(copy.new_id), json!(peer.new_id)], "get",
    )?;
    assert_eq!(edge[0]["n"], 1);
    assert_eq!(scalar(&db, "SELECT count(*) FROM trash_pending_links")?, 0);
    Ok(())
}

#[test]
fn 復元と取り消しで結んだ線は両側を順に再削除して復元しても一本() -> anyhow::Result<()> {
    let db = test_db();
    run(&db, CHAPTER_MAP)?;
    let deleted = stage_tree(&db, "chapter", true)?;
    let a = restore(&db, restore_request("a"))?;
    assert_eq!(scalar(&db, "SELECT count(*) FROM trash_pending_links")?, 1);
    undo_node(&db, &deleted, "chapter", "folder", None, "a0")?;
    let undone = undo_node(&db, &deleted, "b", "scene", Some("chapter"), "a1")?;
    assert_eq!(undone["skippedLinks"], json!([]));
    assert_eq!(scalar(&db, "SELECT count(*) FROM map_edges")?, 1);
    assert_eq!(scalar(&db, "SELECT count(*) FROM trash_pending_links")?, 0);

    let again = stage_tree(&db, &a.new_id, false)?;
    let mut item = structure_payload("again", "scene", json!({
        "originalId":a.new_id,"title":"場面","body":"{}"
    }));
    item.link_receipt_id = again["sceneLinkSnapshots"][0]["receiptId"].as_str().map(str::to_owned);
    create(&db, item)?;
    let a = restore(&db, restore_request("again"))?;
    assert_eq!(scalar(&db, "SELECT count(*) FROM map_edges")?, 1);
    stage_tree(&db, "b", true)?;
    let b = restore(&db, restore_request("item"))?;
    assert_eq!(scalar(&db, "SELECT count(*) FROM map_edges")?, 1);
    assert_eq!(scalar(&db, "SELECT count(*) FROM trash_pending_links")?, 0);
    assert!(a.skipped_links.is_empty(), "{:?}", a.skipped_links);
    assert!(b.skipped_links.is_empty(), "{:?}", b.skipped_links);
    Ok(())
}
