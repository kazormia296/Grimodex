use super::*;
use crate::foreshadow;
use serde_json::from_value;

const BODY: &str = r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"合成文"}]}]}"#;

fn fixture() -> anyhow::Result<Database> {
    let db = test_db();
    scene_sql(&db, &format!("INSERT INTO tree_nodes(id,project_id,node_type,content) VALUES
            ('s','default-project','scene','{BODY}'),('t','default-project','scene','{BODY}');
        INSERT INTO codex_entries(id,project_id,type,name) VALUES('x','default-project','lore','項目');
        INSERT INTO foreshadows(id,project_id,title,mechanism,payoff_scene_id,payoff_from_pos,payoff_to_pos,created_at,updated_at)
            VALUES('f','default-project','題','仕組み','t',1,3,0,0);
        INSERT INTO foreshadow_setups(id,foreshadow_id,scene_id,from_pos,to_pos,kind,semantic_key,created_at,updated_at) VALUES
            ('a','f','s',1,2,'designated_existing','f|s|1|2',1,2),
            ('b','f','t',2,3,'designated_existing','f|t|2|3',1,2);
        UPDATE foreshadow_setups SET attribution='ai',ai_strength='strong',ai_reasoning='判断',
            ai_rationale='根拠',last_evaluated_at=42,is_orphan=1 WHERE id='a';
        INSERT INTO foreshadow_payoffs(id,foreshadow_id,scene_id,is_primary,from_pos,to_pos,semantic_key,created_at,updated_at)
            VALUES('p','f','t',1,1,3,'f|t|1|3',1,2);
        INSERT INTO foreshadow_setup_payoff_links VALUES('f','a','p','unspecified','説明',1);"))?;
    foreshadow::link_codex(
        &db,
        foreshadow::ForeshadowCodexLinkPayload {
            foreshadow_id: "f".into(),
            codex_id: "x".into(),
            project_id: PROJECT.into(),
            base_version: 0,
            context: Default::default(),
        },
    )?;
    Ok(db)
}

fn snapshot(db: &Database, id: &str) -> anyhow::Result<Value> {
    db.with_conn(|conn| crate::narrative_extraction::collect_aggregate_snapshot(conn, PROJECT, id))
}

fn discard(db: &Database, id: &str, item: &str) -> anyhow::Result<Value> {
    let before = snapshot(db, id)?;
    let receipt = foreshadow::delete(
        db,
        foreshadow::ForeshadowDeletePayload {
            id: id.into(),
            project_id: PROJECT.into(),
            base_version: before["version"].as_i64().unwrap(),
            context: Default::default(),
        },
    )?;
    create(
        db,
        structure_payload(
            item,
            "foreshadow",
            json!({
                "originalId":id,"projectId":PROJECT,"title":before["title"],"payoffSceneRef":before["payoffSceneId"],
                "payoffFromPos":before["payoffFromPos"],"payoffToPos":before["payoffToPos"]
            }),
        ),
    )?;
    Ok(receipt)
}

fn rename(db: &Database, id: &str) -> anyhow::Result<Value> {
    let request = uuid::Uuid::new_v4().to_string();
    foreshadow::update(
        db,
        id.into(),
        from_value(json!({
            "requestId":request,"eventUid":request,"projectId":PROJECT,"sessionId":"session","origin":"human",
            "baseVersion":snapshot(db,id)?["version"],"title":"変更後"
        }))?,
    )
}

fn undo(db: &Database, receipt: &Value) -> anyhow::Result<()> {
    crate::agent_writes::agent_undo_journal_wire_impl(
        db,
        from_value(json!({
            "requestId":uuid::Uuid::new_v4().to_string(),"projectId":PROJECT,"sessionId":"session",
            "journalId":receipt["undoJournalId"],"direction":"undo","origin":"undo",
            "originalTransactionId":receipt["maintenanceTransactionId"],"undoJournalId":receipt["undoJournalId"],
            "authorityRoute":"history-replay","caller":"undo-redo-command",
            "controls":["original-transaction","journal-lineage","typed-writer","occ","change-event","change-feed"]
        }))?,
    )?;
    Ok(())
}

fn children(value: &Value) -> Value {
    json!([
        value["setups"].as_array().unwrap().len(),
        value["payoffs"].as_array().unwrap().len(),
        value["supportEdges"].as_array().unwrap().len(),
        value["codexEntryIds"].as_array().unwrap().len()
    ])
}

#[test]
fn 復元した伏線に仕込みと回収と結びと項目を戻し変更を一度だけ記す() -> anyhow::Result<()> {
    let db = fixture()?;
    discard(&db, "f", "item")?;
    let result = restore(&db, restore_request("item"))?;
    let after = snapshot(&db, &result.new_id)?;
    assert_eq!(children(&after), json!([2, 1, 1, 1]));
    assert_eq!(after["mechanism"], "仕組み");
    assert_eq!(after["codexEntryIds"], json!(["x"]));
    assert_eq!(after["payoffs"][0]["isPrimary"], 1);
    assert_eq!(
        after["supportEdges"][0],
        json!({"foreshadowId":result.new_id,"setupId":"a","payoffId":"p","bridgeKind":"unspecified","explanation":"説明"})
    );
    assert_eq!(
        count(
            &db,
            "SELECT count(*) FROM foreshadow_setups WHERE created_at=updated_at AND created_at>2"
        )?,
        2
    );
    assert_eq!(json!(result.skipped_links), json!([]));
    assert!(result.broken_links.is_empty());
    assert_eq!(count(&db,"SELECT count(*) FROM narrative_change_events WHERE object_key_json->>'foreshadowId'='restored-foreshadow:item'")?,1);
    undo(&db, &rename(&db, &result.new_id)?)?;
    assert_eq!(snapshot(&db, &result.new_id)?["title"], "題");
    undo(&db, &discard(&db, &result.new_id, "again")?)?;
    assert_eq!(
        children(&snapshot(&db, &result.new_id)?),
        json!([2, 1, 1, 1])
    );
    Ok(())
}

#[test]
fn 仕込みの孤立と自動評価の由来を保つ() -> anyhow::Result<()> {
    let db = fixture()?;
    discard(&db, "f", "item")?;
    restore(&db, restore_request("item"))?;
    assert_eq!(count(&db,"SELECT count(*) FROM foreshadow_setups WHERE id='a' AND is_orphan=1
        AND attribution='ai' AND ai_rationale='根拠' AND ai_strength='strong' AND ai_reasoning='判断' AND last_evaluated_at=42")?,1);
    Ok(())
}

#[test]
fn 場面がない仕込みとその結びを一度ずつ知らせる() -> anyhow::Result<()> {
    let db = fixture()?;
    discard(&db, "f", "item")?;
    delete_scene(&db, "s")?;
    let result = restore(&db, restore_request("item"))?;
    assert_eq!(
        json!(result.skipped_links),
        json!([
            {"kind":"setups","reason":"missing","count":1},
            {"kind":"payoffSupport","reason":"missing","count":1}
        ])
    );
    assert_eq!(
        children(&snapshot(&db, &result.new_id)?),
        json!([1, 1, 0, 1])
    );
    Ok(())
}

fn discard_scene(db: &Database, id: &str) -> anyhow::Result<()> {
    let deleted = delete_scene(db, id)?;
    let mut input = structure_payload(
        id,
        "scene",
        json!({"originalId":id,"title":"場面","body":BODY,"metadata":{"sortOrder":"a0"}}),
    );
    input.link_receipt_id = from_value(deleted["sceneLinkSnapshots"][0]["receiptId"].clone())?;
    create(db, input)?;
    Ok(())
}

#[test]
fn 場面と伏線の削除と復元はどちらが先でも仕込みと結びを一度だけ戻す() -> anyhow::Result<()> {
    for scene_first in [false, true] {
        for scene_back in [false, true] {
            let db = fixture()?;
            if scene_first {
                discard_scene(&db, "s")?;
            }
            discard(&db, "f", "item")?;
            if !scene_first {
                discard_scene(&db, "s")?;
            }
            for item in if scene_back {
                ["s", "item"]
            } else {
                ["item", "s"]
            } {
                restore(&db, restore_request(item))?;
            }
            assert_eq!(count(&db,"SELECT count(*) FROM foreshadow_setups WHERE id='a' AND scene_id='restored-scene:s' AND foreshadow_id='restored-foreshadow:item'")?,1,"{scene_first} {scene_back}");
            assert_eq!(
                children(&snapshot(&db, "restored-foreshadow:item")?),
                json!([2, 1, 1, 1])
            );
            assert_eq!(count(&db, "SELECT count(*) FROM trash_pending_links")?, 0);
            rename(&db, "restored-foreshadow:item")?;
        }
    }
    Ok(())
}

#[test]
fn 両端の場面と項目を待つ伏線は最後の復元で結びを戻す() -> anyhow::Result<()> {
    for order in [["item", "s", "t", "entry"], ["entry", "item", "t", "s"]] {
        let db = fixture()?;
        discard(&db, "f", "item")?;
        discard_scene(&db, "s")?;
        discard_scene(&db, "t")?;
        crate::agent_writes::agent_codex_delete_impl(
            &db,
            from_value(
                json!({"projectId":PROJECT,"sessionId":"session","surface":"manual","entryId":"x","baseVersion":0}),
            )?,
        )?;
        record(&db, "entry", "codex-entry", "x", &Value::Null)?;
        for item in order {
            restore(&db, restore_request(item))?;
        }
        let after = snapshot(&db, "restored-foreshadow:item")?;
        assert_eq!(children(&after), json!([2, 1, 1, 1]));
        assert_eq!(
            after["codexEntryIds"],
            json!(["restored-codex-entry:entry"])
        );
        assert_eq!(after["payoffSceneId"], "restored-scene:t");
        assert_eq!(count(&db, "SELECT count(*) FROM trash_pending_links")?, 0);
        rename(&db, "restored-foreshadow:item")?;
    }
    Ok(())
}

#[test]
fn 削除を取り消した伏線から子を複製しない() -> anyhow::Result<()> {
    let db = fixture()?;
    undo(&db, &discard(&db, "f", "item")?)?;
    let original = snapshot(&db, "f")?;
    let result = restore(&db, restore_request("item"))?;
    assert_eq!(snapshot(&db, "f")?, original);
    assert_eq!(
        children(&snapshot(&db, &result.new_id)?),
        json!([0, 0, 0, 0])
    );
    assert_eq!(
        json!(result.skipped_links),
        json!([
            {"kind":"setups","reason":"occupied","count":2},{"kind":"payoffs","reason":"occupied","count":1},
            {"kind":"payoffSupport","reason":"occupied","count":1},{"kind":"codexLink","reason":"occupied","count":1}
        ])
    );
    Ok(())
}

#[test]
fn 同じ伏線を再削除して二つの記録から戻しても子を複製しない() -> anyhow::Result<()> {
    let db = fixture()?;
    undo(&db, &discard(&db, "f", "old")?)?;
    rename(&db, "f")?;
    discard(&db, "f", "new")?;
    let first = restore(&db, restore_request("old"))?;
    let second = restore(&db, restore_request("new"))?;
    assert_eq!(
        children(&snapshot(&db, &first.new_id)?),
        json!([2, 1, 1, 1])
    );
    assert_eq!(
        children(&snapshot(&db, &second.new_id)?),
        json!([0, 0, 0, 0])
    );
    Ok(())
}

#[test]
fn 削除履歴がないか読めない場合は件数を出さず親だけ戻す() -> anyhow::Result<()> {
    for sql in [
        "DELETE FROM undo_journal",
        "UPDATE undo_journal SET before_json='{' WHERE op_kind='delete'",
    ] {
        let db = fixture()?;
        discard(&db, "f", "item")?;
        scene_sql(&db, sql)?;
        let result = restore(&db, restore_request("item"))?;
        assert_eq!(result.broken_links, ["linksNotSaved"]);
        assert!(result.skipped_links.is_empty());
        let after = snapshot(&db, &result.new_id)?;
        assert_eq!(after["mechanism"], Value::Null);
        assert_eq!(children(&after), json!([0, 0, 0, 0]));
    }
    Ok(())
}

#[test]
fn 壊れた仕込みだけを見送り別作品の相手には付けない() -> anyhow::Result<()> {
    for invalid in [true, false] {
        let db = fixture()?;
        discard(&db, "f", "item")?;
        if invalid {
            scene_sql(&db,"UPDATE undo_journal SET before_json=json_set(before_json,'$.setups[1]',42) WHERE op_kind='delete'")?;
        } else {
            scene_sql(&db,"INSERT INTO projects(id,title) VALUES ('other','別');
                INSERT INTO tree_nodes(id,project_id,node_type) VALUES ('other-s','other','scene');
                INSERT INTO codex_entries(id,project_id,type) VALUES ('other-x','other','lore');
                UPDATE undo_journal SET before_json=json_set(before_json,'$.setups[1].sceneId','other-s','$.codexEntryIds[0]','other-x') WHERE op_kind='delete'")?;
        }
        let result = restore(&db, restore_request("item"))?;
        assert_eq!(
            json!(result.skipped_links),
            if invalid {
                json!([{"kind":"setups","reason":"unreadable","count":1}])
            } else {
                json!([
                    {"kind":"setups","reason":"mismatch","count":1},{"kind":"codexLink","reason":"mismatch","count":1}
                ])
            }
        );
        assert_eq!(
            children(&snapshot(&db, &result.new_id)?),
            json!([1, 1, 1, usize::from(invalid)])
        );
    }
    Ok(())
}

#[test]
fn 範囲外の仕込みは復元時でなく本文を保存した時に孤立する() -> anyhow::Result<()> {
    let db = fixture()?;
    discard(&db, "f", "item")?;
    scene_sql(&db,"UPDATE undo_journal SET before_json=json_set(before_json,'$.setups[0].sceneId','t',
        '$.setups[0].fromPos',99,'$.setups[0].toPos',100,'$.setups[0].isOrphan',0) WHERE op_kind='delete'")?;
    let result = restore(&db, restore_request("item"))?;
    assert_eq!(
        count(
            &db,
            "SELECT count(*) FROM foreshadow_setups WHERE id='a' AND from_pos=99 AND is_orphan=0"
        )?,
        1
    );
    db.with_conn(|conn| {
        crate::narrative_extraction::ensure_scene_scope_binding_in_tx(
            conn,
            PROJECT,
            "t",
            "2099-01-01T00:00:00Z",
            crate::narrative_extraction::SceneScopeInit::UnknownRepairOrRestore,
        )
    })?;
    let save = from_value(json!({
        "projectId":PROJECT,"sceneId":"t","sessionId":"session","origin":"human",
        "requestId":"save","eventUid":"save","baseVersion":count(&db,"SELECT version FROM tree_nodes WHERE id='t'")?,"includeSidecars":true,
        "updatedAt":"2100-01-01T00:00:00Z","contentJson":BODY,"charCount":3,"docContentSize":5,
        "unplacedBeatsDoc":"[]","authorshipSpans":[],"foreshadowSetups":[{"id":"b","foreshadowId":result.new_id,"fromPos":2,"toPos":3,"baseVersion":0}],
        "foreshadowPayoffs":[],"foreshadowBaseVersions":{(result.new_id):0},"annotationAnchors":[],"beatMentions":[],"beatPovOverrides":[]
    }))?;
    crate::scene_body::save_scene_body_bundle(&db, save)?;
    assert_eq!(
        count(&db, "SELECT is_orphan FROM foreshadow_setups WHERE id='a'")?,
        1
    );
    assert_eq!(
        count(&db, "SELECT is_orphan FROM foreshadow_setups WHERE id='b'")?,
        0
    );
    Ok(())
}

#[test]
fn 主の回収が本文に収まらなければ仕込みだけ戻す() -> anyhow::Result<()> {
    let db = fixture()?;
    discard(&db, "f", "item")?;
    scene_sql(
        &db,
        "UPDATE tree_nodes SET content='{\"type\":\"doc\",\"content\":[]}' WHERE id='t'",
    )?;
    let result = restore(&db, restore_request("item"))?;
    let after = snapshot(&db, &result.new_id)?;
    assert_eq!(children(&after), json!([2, 0, 0, 1]));
    assert_eq!(after["payoffSceneId"], Value::Null);
    assert!(result
        .skipped_links
        .iter()
        .any(|link| link.kind == "payoffs" && link.reason == "notRestored" && link.count == 1));
    Ok(())
}

#[test]
fn 子の書込みに失敗したら親とゴミ箱も元に戻す() -> anyhow::Result<()> {
    let db = fixture()?;
    discard(&db, "f", "item")?;
    scene_sql(&db,"CREATE TRIGGER fail_link BEFORE INSERT ON foreshadow_codex_links BEGIN SELECT RAISE(ABORT,'失敗'); END")?;
    assert!(restore(&db, restore_request("item")).is_err());
    for table in ["foreshadows", "foreshadow_setups", "trash_restored_ids"] {
        assert_eq!(count(&db, &format!("SELECT count(*) FROM {table}"))?, 0);
    }
    assert_eq!(count(&db, "SELECT count(*) FROM trash_items")?, 1);
    Ok(())
}

#[test]
fn 二つの場面の間に伏線を削除しても両方の復元後に組を結ぶ() -> anyhow::Result<()> {
    for order in [["s", "item", "t"], ["item", "s", "t"], ["t", "item", "s"]] {
        let db = fixture()?;
        discard_scene(&db, "s")?;
        discard(&db, "f", "item")?;
        discard_scene(&db, "t")?;
        for item in order {
            restore(&db, restore_request(item))?;
        }
        assert_eq!(
            children(&snapshot(&db, "restored-foreshadow:item")?),
            json!([2, 1, 1, 1]),
            "{order:?}"
        );
        assert_eq!(count(&db, "SELECT count(*) FROM trash_pending_links")?, 0);
    }
    Ok(())
}

#[test]
fn 保留中の伏線を再削除しても場面の結びを新しい番号に戻す() -> anyhow::Result<()> {
    let db = fixture()?;
    discard_scene(&db, "s")?;
    discard(&db, "f", "item")?;
    discard_scene(&db, "t")?;
    let first = restore(&db, restore_request("item"))?;
    restore(&db, restore_request("s"))?;
    discard(&db, &first.new_id, "again")?;
    let second = restore(&db, restore_request("again"))?;
    restore(&db, restore_request("t"))?;
    assert_eq!(
        children(&snapshot(&db, &second.new_id)?),
        json!([2, 1, 1, 1])
    );
    assert_eq!(count(&db, "SELECT count(*) FROM trash_pending_links")?, 0);
    Ok(())
}

#[test]
fn 壊れた重複行で正常な仕込みの結びを失わない() -> anyhow::Result<()> {
    let db = fixture()?;
    discard(&db, "f", "item")?;
    scene_sql(
        &db,
        "UPDATE undo_journal SET before_json=json_insert(before_json,'$.setups[#]',
        json_object('id','a','sceneId','s','foreshadowId',42)) WHERE op_kind='delete'",
    )?;
    let result = restore(&db, restore_request("item"))?;
    assert_eq!(
        children(&snapshot(&db, &result.new_id)?),
        json!([2, 1, 1, 1])
    );
    assert_eq!(
        json!(result.skipped_links),
        json!([{"kind":"setups","reason":"unreadable","count":1}])
    );
    Ok(())
}

#[test]
fn 元の伏線が生きていれば項目の復元を待たない() -> anyhow::Result<()> {
    let db = fixture()?;
    undo(&db, &discard(&db, "f", "item")?)?;
    crate::agent_writes::agent_codex_delete_impl(
        &db,
        from_value(json!({
            "projectId":PROJECT,"sessionId":"session","surface":"manual","entryId":"x","baseVersion":0
        }))?,
    )?;
    record(&db, "entry", "codex-entry", "x", &Value::Null)?;
    let result = restore(&db, restore_request("item"))?;
    assert_eq!(count(&db, "SELECT count(*) FROM trash_pending_links")?, 0);
    assert!(result
        .skipped_links
        .iter()
        .any(|link| link.kind == "codexLink" && link.reason == "occupied" && link.count == 1));
    Ok(())
}

#[test]
fn 削除応答は孤立を含む仕込みと回収と項目だけを数える() -> anyhow::Result<()> {
    for (sql, expected) in [
        ("INSERT INTO foreshadow_setups(id,foreshadow_id,scene_id,from_pos,to_pos,kind,is_orphan,semantic_key,created_at,updated_at)
            VALUES('a','f','s',1,2,'designated_existing',1,'f|s|1|2',1,2)", 1),
        ("INSERT INTO foreshadow_payoffs(id,foreshadow_id,scene_id,is_orphan,semantic_key,created_at,updated_at)
            VALUES('p','f','s',1,'f|s||',1,2)", 1),
        ("INSERT INTO foreshadow_codex_links VALUES('f','x')", 1),
        ("", 0),
    ] {
        let db = test_db();
        scene_sql(&db, "INSERT INTO tree_nodes(id,project_id,node_type) VALUES('s','default-project','scene');
            INSERT INTO codex_entries(id,project_id,type) VALUES('x','default-project','lore');
            INSERT INTO foreshadows(id,project_id,title,created_at,updated_at) VALUES('f','default-project','題',0,0);")?;
        scene_sql(&db, sql)?;
        assert_eq!(discard(&db, "f", "item")?["linkCount"], expected, "{sql}");
    }
    assert_eq!(discard(&fixture()?, "f", "item")?["linkCount"], 4);
    Ok(())
}
