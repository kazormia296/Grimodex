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
    assert_eq!(
        not_saved(&result),
        rows(&[("chatSession", 1), ("versions", 1)])
    );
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
