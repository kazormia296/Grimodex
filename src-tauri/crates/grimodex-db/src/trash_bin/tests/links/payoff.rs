use super::*;
use crate::foreshadow;
use serde_json::from_value;

const BODY: &str = r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"合成文"}]}]}"#;

fn fixture(kind: &str) -> anyhow::Result<Database> {
    let db = test_db();
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO tree_nodes(id,project_id,node_type,title,sort_order,content)
             VALUES('s',?1,?2,'S','a0',?3)",
            [PROJECT, kind, BODY],
        )?;
        conn.execute_batch(
            "INSERT INTO foreshadows(id,project_id,title,intent,payoff_scene_id,payoff_from_pos,payoff_to_pos,version,created_at,updated_at)
             VALUES('f','default-project','F','意図','s',1,3,1,10,10);",
        )?;
        Ok(())
    })?;
    Ok(db)
}

fn request(db: &Database, id: &str) -> anyhow::Result<Value> {
    Ok(json!({
        "requestId":id,"eventUid":id,"projectId":PROJECT,"sessionId":"session","surface":"manual",
        "origin":"human","authorityRoute":"human-direct","caller":"human-ui",
        "controls":["runtime-policy","actor-context","typed-writer","occ","change-event","change-feed"],
        "baseVersion":count(db,"SELECT version FROM foreshadows WHERE id='f'")?
    }))
}

fn edit(db: &Database, id: &str, fields: Value) -> anyhow::Result<()> {
    let context = request(db, id)?;
    let mut patch = context.clone();
    for (name, value) in fields.as_object().unwrap() {
        patch[name] = value.clone();
    }
    foreshadow::update_with_renderer_authority(
        db,
        "f".into(),
        from_value(patch)?,
        Some(from_value(context)?),
    )?;
    Ok(())
}

fn trash_scene(db: &Database, body: &str) -> anyhow::Result<()> {
    trash_scene_as(db, "s", "item", body)
}

fn trash_scene_as(db: &Database, id: &str, item: &str, body: &str) -> anyhow::Result<()> {
    let deleted = delete_scene(db, id)?;
    let mut payload = structure_payload(
        item,
        "scene",
        json!({
            "originalId":id, "title":"S", "metadata":{"sortOrder":"a0"}, "body":body
        }),
    );
    payload.link_receipt_id = from_value(deleted["sceneLinkSnapshots"][0]["receiptId"].clone())?;
    create(db, payload)?;
    Ok(())
}

fn trash_foreshadow(db: &Database) -> anyhow::Result<()> {
    let mut delete = request(db, "delete-f")?;
    delete["id"] = json!("f");
    foreshadow::delete_with_renderer_authority(
        db,
        from_value(delete.clone())?,
        Some(from_value(delete)?),
    )?;
    assert_eq!(count(db, "SELECT count(*) FROM foreshadows")?, 0);
    create(
        db,
        structure_payload(
            "root",
            "foreshadow",
            json!({
                "originalId":"f", "projectId":PROJECT, "title":"F", "intent":"意図",
                "payoffSceneRef":"s", "payoffFromPos":1, "payoffToPos":3
            }),
        ),
    )?;
    Ok(())
}

fn payoff(db: &Database) -> anyhow::Result<Value> {
    db.with_conn(|conn| {
        let raw: String = conn.query_row(
            "SELECT json_array(payoff_scene_id,payoff_from_pos,payoff_to_pos) FROM foreshadows",
            [],
            |r| r.get(0),
        )?;
        Ok(serde_json::from_str(&raw)?)
    })
}

fn one_skipped(result: &TrashBinRestoreResult) {
    assert_eq!(result.skipped_links.len(), 1, "{result:?}");
    assert_eq!(result.skipped_links[0].kind, "payoffScene");
    assert_eq!(result.skipped_links[0].count, 1);
    assert!(!result.broken_links.iter().any(|k| k == "payoffScene"));
}

#[test]
fn 場面の削除後に伏線の題だけを変えても回収位置を復元する() -> anyhow::Result<()> {
    let db = fixture("scene")?;
    trash_scene(&db, BODY)?;
    edit(&db, "rename", json!({"title":"変更後"}))?;
    let result = restore(&db, restore_request("item"))?;
    assert_eq!(payoff(&db)?, json!([result.new_id, 1, 3]));
    assert_eq!(
        count(&db, "SELECT count(*) FROM foreshadows WHERE title='変更後'")?,
        1
    );
    assert!(result.skipped_links.is_empty());
    assert_eq!(count(&db, "SELECT count(*) FROM narrative_change_events e
        JOIN narrative_change_transactions t ON t.id=e.transaction_id
        WHERE t.source_domain='trash.restore' AND e.object_key_json->>'foreshadowId'='f'
          AND e.changed_paths_json LIKE '%/payoffFromPos%' AND e.changed_paths_json LIKE '%/payoffToPos%'")?, 1);
    Ok(())
}

#[test]
fn 場面の削除を取り消すと元の番号に回収位置と仕込みの結びを戻す() -> anyhow::Result<()> {
    let db = fixture("scene")?;
    scene_sql(&db, "INSERT INTO foreshadow_setups(id,foreshadow_id,scene_id,from_pos,to_pos,kind,semantic_key,created_at,updated_at)
            VALUES ('u','f','s',1,2,'designated_existing','f|s|1|2',4,5);
        INSERT INTO foreshadow_payoffs(id,foreshadow_id,scene_id,is_primary,from_pos,to_pos,semantic_key,created_at,updated_at)
            VALUES ('p','f','s',1,1,3,'f|s|1|3',6,7);
        INSERT INTO foreshadow_setup_payoff_links VALUES ('f','u','p','unspecified','理由',8);")?;
    let deleted = delete_scene(&db, "s")?;
    let undo = json!({
        "requestId":"undo-s","eventUid":"undo-s","projectId":PROJECT,"sessionId":"session","surface":"manual",
        "origin":"undo","authorityRoute":"history-replay","caller":"history-controller",
        "controls":["original-transaction","journal-lineage","typed-writer","occ","change-event","change-feed"],
        "id":"s","nodeType":"scene","title":"S","sortOrder":"a0","content":BODY,
        "linkReceiptId":deleted["sceneLinkSnapshots"][0]["receiptId"],
        "originalTransactionId":deleted["maintenanceTransactionId"],"undoJournalId":deleted["undoJournalId"]
    });
    let result = crate::domain_writes::tree_node_create_wire_with_authority(
        &db,
        from_value(undo.clone())?,
        Some(from_value(undo)?),
    )?;
    assert_eq!(result["skippedLinks"], json!([]));
    assert_eq!(payoff(&db)?, json!(["s", 1, 3]));
    assert_eq!(count(&db, "SELECT count(*) FROM foreshadow_setup_payoff_links WHERE foreshadow_id='f' AND setup_id='u' AND payoff_id='p'")?, 1);
    Ok(())
}

#[test]
fn 伏線の復元で同じメモの同じ回収位置に戻す() -> anyhow::Result<()> {
    let db = fixture("note")?;
    trash_foreshadow(&db)?;
    let result = restore(&db, restore_request("root"))?;
    assert_eq!(payoff(&db)?, json!(["s", 1, 3]));
    assert!(result.skipped_links.is_empty() && result.broken_links.is_empty());
    Ok(())
}

#[test]
fn 回収位置は段落の両端と補助文字の二単位を含む文書の大きさで判定する() -> anyhow::Result<()> {
    let db = fixture("note")?;
    scene_sql(
        &db,
        r#"UPDATE tree_nodes SET content='{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"𠮷"}]}]}' WHERE id='s'"#,
    )?;
    db.with_conn(|conn| {
        assert!(foreshadow::payoff_fits_document(
            conn,
            PROJECT,
            "s",
            Some(0),
            Some(4)
        )?);
        assert!(!foreshadow::payoff_fits_document(
            conn,
            PROJECT,
            "s",
            Some(0),
            Some(5)
        )?);
        Ok(())
    })
}

#[test]
fn メモが消えていれば位置も戻さず一件知らせる() -> anyhow::Result<()> {
    let db = fixture("note")?;
    trash_foreshadow(&db)?;
    scene_sql(&db, "DELETE FROM tree_nodes WHERE id='s'")?;
    one_skipped(&restore(&db, restore_request("root"))?);
    assert_eq!(payoff(&db)?, json!([null, null, null]));
    Ok(())
}

#[test]
fn 削除後に作者が付け替えた回収先も明示的に外した回収先も上書きしない() -> anyhow::Result<()> {
    for clear in [false, true] {
        let db = fixture("scene")?;
        scene_sql(
            &db,
            "INSERT INTO tree_nodes(id,project_id,node_type,content)
            SELECT 'other',project_id,node_type,content FROM tree_nodes WHERE id='s'",
        )?;
        trash_scene(&db, BODY)?;
        edit(
            &db,
            "replace",
            json!({"payoffSceneId":"other","payoffFromPos":2,"payoffToPos":4}),
        )?;
        if clear {
            edit(
                &db,
                "clear",
                json!({"payoffSceneId":null,"payoffFromPos":null,"payoffToPos":null}),
            )?;
        }
        let expected = payoff(&db)?;
        one_skipped(&restore(&db, restore_request("item"))?);
        assert_eq!(payoff(&db)?, expected);
    }
    Ok(())
}

#[test]
fn 付け替え先も消えた後に元の場面を先に戻しても回収位置は書かず付け替え先の復元で結ぶ() -> anyhow::Result<()> {
    let db = fixture("scene")?;
    scene_sql(
        &db,
        "INSERT INTO tree_nodes(id,project_id,node_type,content)
        SELECT 'other',project_id,node_type,content FROM tree_nodes WHERE id='s'",
    )?;
    trash_scene(&db, BODY)?;
    edit(
        &db,
        "replace",
        json!({"payoffSceneId":"other","payoffFromPos":2,"payoffToPos":4}),
    )?;
    trash_scene_as(&db, "other", "item-other", BODY)?;
    let before = payoff(&db)?;
    one_skipped(&restore(&db, restore_request("item"))?);
    assert_eq!(payoff(&db)?, before);
    let other = restore(&db, restore_request("item-other"))?;
    assert!(other.skipped_links.is_empty());
    assert_eq!(payoff(&db)?, json!([other.new_id, 2, 4]));
    Ok(())
}

#[test]
fn 復元した文書に収まらない回収位置は場面ごと見送る() -> anyhow::Result<()> {
    let db = fixture("scene")?;
    trash_scene(&db, r#"{"type":"doc","content":[{"type":"paragraph"}]}"#)?;
    edit(&db, "rename", json!({"title":"変更後"}))?;
    one_skipped(&restore(&db, restore_request("item"))?);
    assert_eq!(payoff(&db)?, json!([null, null, null]));
    Ok(())
}

#[test]
fn 主の回収行も復元した文書に収まる時だけ入れる() -> anyhow::Result<()> {
    for (body, kept) in [
        (BODY, 1),
        (r#"{"type":"doc","content":[{"type":"paragraph"}]}"#, 0),
    ] {
        let db = fixture("scene")?;
        scene_sql(&db, "INSERT INTO foreshadow_payoffs(id,foreshadow_id,scene_id,is_primary,from_pos,to_pos,semantic_key,created_at,updated_at)
            VALUES ('p','f','s',1,1,3,'f|s|1|3',6,7);")?;
        trash_scene(&db, body)?;
        let result = restore(&db, restore_request("item"))?;
        assert_eq!(count(&db, "SELECT count(*) FROM foreshadow_payoffs")?, kept);
        assert_eq!(result.skipped_links.is_empty(), kept == 1, "{result:?}");
        if kept == 0 {
            assert_eq!(payoff(&db)?[0], Value::Null);
        }
    }
    Ok(())
}

#[test]
fn 位置欄のない旧控えは残った範囲を使い壊れた控えは一件だけ見送る() -> anyhow::Result<()> {
    for old in [true, false] {
        let db = fixture("scene")?;
        trash_scene(&db, BODY)?;
        scene_sql(
            &db,
            if old {
                "UPDATE trash_link_snapshots SET rows_json=json_remove(rows_json,
             '$.rows.payoffScene[0].payoff_from_pos','$.rows.payoffScene[0].payoff_to_pos')"
            } else {
                "UPDATE trash_link_snapshots SET rows_json=json_set(rows_json,
             '$.rows.payoffScene[0].payoff_from_pos','x')"
            },
        )?;
        let result = restore(&db, restore_request("item"))?;
        if old {
            assert_eq!(payoff(&db)?, json!([result.new_id, 1, 3]));
        } else {
            one_skipped(&result);
            assert_eq!(payoff(&db)?[0], Value::Null);
        }
    }
    Ok(())
}

#[test]
fn 保留の再開でも文書末尾の回収位置を復元する() -> anyhow::Result<()> {
    let db = fixture("scene")?;
    trash_foreshadow(&db)?;
    trash_scene(
        &db,
        r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"あ"}]}]}"#,
    )?;
    let root = restore(&db, restore_request("root"))?;
    one_skipped(&root);
    assert_eq!(root.skipped_links[0].reason, "pending");
    assert_eq!(payoff(&db)?, json!([null, null, null]));
    let scene = restore(&db, restore_request("item"))?;
    assert_eq!(payoff(&db)?, json!([scene.new_id, 1, 3]));
    Ok(())
}
