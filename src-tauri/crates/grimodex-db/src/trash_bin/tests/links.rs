use super::*;

fn count(db: &Database, sql: &str) -> anyhow::Result<i64> {
    db.with_conn(|conn| Ok(conn.query_row(sql, [], |r| r.get(0))?))
}

fn record(
    db: &Database,
    item: &str,
    kind: &str,
    original: &str,
    receipt: &Value,
) -> anyhow::Result<()> {
    let payload = structure_payload(
        item,
        kind,
        json!({
            "originalId": original, "title":"メモ", "category":"lore", "name":"項目",
            "contextMode":"hidden", "body":"{}", "tags":"[]"
        }),
    );
    let mut request = serde_json::to_value(payload)?;
    request["linkReceiptId"] = receipt["receiptId"].clone();
    create(db, serde_json::from_value(request)?)?;
    Ok(())
}

#[test]
fn 読めた数と読めない数を削除の応答と復元の知らせに使う() -> anyhow::Result<()> {
    let db = test_db();
    db.with_conn(|conn| {
        conn.execute_batch(
            "INSERT INTO snippets (id, project_id) VALUES ('s','default-project');
            INSERT INTO chat_sessions (id,project_id) VALUES ('chat','default-project');
            INSERT INTO chat_session_pinned_codex (id,session_id,snippet_id,with_children)
            VALUES ('pin','chat','s',x'00');",
        )?;
        Ok(())
    })?;
    let payload = serde_json::from_value::<crate::snippet_writes::SnippetDeletePayload>(json!({
        "projectId":PROJECT, "requestId":"del", "eventUid":"uid", "sessionId":"session",
        "authorityRoute":"human-direct", "caller":"human-ui", "origin":"human",
        "controls":["runtime-policy","actor-context","typed-writer","occ","change-event","change-feed"],
        "snippetId":"s", "baseVersion":0, "collectLinks":true
    }))?;
    let deleted = crate::snippet_writes::delete(&db, payload.clone())?;
    assert_eq!(crate::snippet_writes::delete(&db, payload)?, deleted);
    let receipt = &deleted["linkSnapshot"];
    assert_eq!(receipt["count"], 0);
    assert_eq!(receipt["unreadable"], 1);
    assert!(record(&db, "wrong", "snippet", "other", receipt).is_err());
    assert!(record(&db, "wrong", "scene", "s", receipt).is_err());
    record(&db, "item", "snippet", "s", receipt)?;
    let result = restore(&db, restore_request("item"))?;
    assert!(result.broken_links.is_empty());
    assert_eq!(
        serde_json::to_value(result)?["skippedLinks"],
        json!([{"kind":"spotlight","reason":"unreadable","count":1}])
    );
    Ok(())
}

#[test]
fn 掃除の後に届いた記録は期限を過ぎた削除の応答と照合する() -> anyhow::Result<()> {
    let db = test_db();
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO snippets (id, project_id) VALUES ('s',?1)",
            [PROJECT],
        )?;
        Ok(())
    })?;
    let payload = serde_json::from_value(json!({
        "projectId":PROJECT, "requestId":"del", "eventUid":"uid", "sessionId":"session",
        "authorityRoute":"human-direct", "caller":"human-ui", "origin":"human",
        "controls":["runtime-policy","actor-context","typed-writer","occ","change-event","change-feed"],
        "snippetId":"s", "baseVersion":0, "collectLinks":true
    }))?;
    let deleted = crate::snippet_writes::delete(&db, payload)?;
    let receipt = &deleted["linkSnapshot"];
    db.with_conn(|conn| {
        conn.execute_batch("UPDATE trash_link_snapshots SET created_at=datetime('now','-25 hours');
            UPDATE idempotency_requests SET created_at=datetime('now','-25 hours') WHERE request_id='del'")?;
        Ok(())
    })?;
    prune(&db, PROJECT.to_string(), 60, 100)?;
    assert_eq!(count(&db, "SELECT count(*) FROM trash_link_snapshots")?, 0);
    assert!(record(&db, "wrong", "snippet", "s", &json!({"receiptId":"other"})).is_err());
    assert!(record(&db, "wrong", "snippet", "other", receipt).is_err());
    record(&db, "late", "snippet", "s", receipt)?;
    assert_eq!(
        restore(&db, restore_request("late"))?.broken_links,
        ["linksNotSaved"]
    );
    Ok(())
}

#[test]
fn 保持期間と件数を作品ごとに適用する() -> anyhow::Result<()> {
    let db = test_db();
    db.with_conn(|conn| {
        conn.execute_batch("INSERT INTO trash_link_snapshots(receipt_id,project_id,kind,original_id,rows_json,created_at) VALUES
        ('before','default-project','scene','s','{}',datetime('now','-1439 minutes')),
        ('after','default-project','scene','s','{}',datetime('now','-1441 minutes'));
        INSERT INTO trash_restored_ids(project_id,kind,original_id,new_id,created_at) VALUES
        ('default-project','scene','s','early',datetime('now','-6 days')),
        ('default-project','scene','s','later',datetime('now','-1 day')),
        ('default-project','scene','s','latest',datetime('now'));")?;
        Ok(())
    })?;
    prune(&db, PROJECT.to_string(), 5, 10)?;
    assert_eq!(
        count(
            &db,
            "SELECT COUNT(*) FROM trash_link_snapshots WHERE receipt_id='before'"
        )?,
        1
    );
    assert_eq!(
        count(
            &db,
            "SELECT COUNT(*) FROM trash_link_snapshots WHERE receipt_id='after'"
        )?,
        0
    );
    assert_eq!(count(&db, "SELECT COUNT(*) FROM trash_restored_ids")?, 2);
    prune(&db, PROJECT.to_string(), 5, 1)?;
    assert_eq!(count(&db, "SELECT COUNT(*) FROM trash_restored_ids")?, 1);
    assert_eq!(
        count(
            &db,
            "SELECT COUNT(*) FROM trash_restored_ids WHERE new_id='latest'"
        )?,
        1
    );
    Ok(())
}

#[test]
fn 取り消しは同じ削除の控えだけを一日以内に使う() -> anyhow::Result<()> {
    let db = test_db();
    let capture =
        || db.with_conn(|c| super::super::links::capture(c, PROJECT, "snippet", "s", "journal"));
    let undo = |receipt: &Value| {
        db.with_conn(|c| {
            super::super::links::undo(
                c,
                PROJECT,
                "snippet",
                "s",
                "journal",
                receipt["receiptId"].as_str(),
            )
        })
    };
    let age_unbound = |age: &str| {
        db.with_conn(|c| {
            c.execute(
                "UPDATE trash_link_snapshots SET created_at=datetime('now',?1) WHERE item_id IS NULL",
                [age],
            )?;
            Ok(())
        })
    };
    let old = capture()?;
    record(&db, "first", "snippet", "s", &old)?;
    assert!(!undo(&old)?.expired);
    assert_eq!(count(&db, "SELECT count(*) FROM trash_link_snapshots")?, 1);
    let unbound = capture()?;
    let next = capture()?;
    assert_ne!(old, next);
    assert!(record(&db, "stale", "snippet", "s", &unbound).is_err());
    assert!(undo(&unbound)?.expired);
    assert!(undo(&old)?.expired);
    age_unbound("-1439 minutes")?;
    assert!(!undo(&next)?.expired);
    assert!(undo(&next)?.expired);
    let expired = capture()?;
    age_unbound("-1441 minutes")?;
    record(&db, "late", "snippet", "s", &expired)?;
    assert_eq!(
        count(
            &db,
            "SELECT count(*) FROM trash_link_snapshots WHERE item_id='late'"
        )?,
        0
    );
    assert!(undo(&expired)?.expired);
    assert_eq!(
        restore(&db, restore_request("late"))?.broken_links,
        ["linksNotSaved"]
    );
    let timed_out = capture()?;
    age_unbound("-1441 minutes")?;
    assert!(undo(&timed_out)?.expired);
    prune(&db, PROJECT.to_string(), 9999, 100)?;
    assert!(undo(&old)?.expired);
    assert_eq!(count(&db, "SELECT count(*) FROM trash_link_snapshots")?, 1);
    restore(&db, restore_request("first"))?;
    assert!(!undo(&old)?.expired);
    assert!(undo(&expired)?.expired);
    Ok(())
}

#[test]
fn 両端の復元で関係を新しい番号に結び列と時刻を保つ() -> anyhow::Result<()> {
    let db = test_db();
    let (a, b) = db.with_conn(|conn| {
        conn.execute_batch("INSERT INTO codex_entries(id,project_id,type) VALUES ('a','default-project','lore'), ('b','default-project','lore');
        INSERT INTO codex_relations (id,project_id,from_codex_id,to_codex_id,label,semantic_key,depth_hint) VALUES
        ('r','default-project','b','a',' 仲  間 ','old-key',3),('copy','default-project','b','a','仲 間','old-key',3);
        UPDATE codex_relations SET category='友人', category_source='human';
        INSERT INTO codex_dismissed_relations VALUES ('a','b'),('b','a');
        INSERT INTO codex_tags(id,project_id,name) VALUES ('t','default-project','赤');
        INSERT INTO codex_entry_tags VALUES ('a','t');
        INSERT INTO codex_quick_pins VALUES ('a','2025');
        INSERT INTO tree_nodes(id,project_id,node_type) VALUES ('scene','default-project','scene');
        INSERT INTO scene_codex_pins VALUES ('scene','a','2025');
        INSERT INTO events(id,project_id) VALUES ('e','default-project');
        INSERT INTO event_participants VALUES ('e','a','参加');
        INSERT INTO foreshadows(id,project_id,title,created_at,updated_at) VALUES ('f','default-project','伏線',0,0);
        INSERT INTO foreshadow_codex_links VALUES ('f','a');
        INSERT INTO codex_detail_definitions(id,project_id,type_slug,name) VALUES('d','default-project','lore','定義');
        INSERT INTO codex_detail_values(id,entry_id,definition_id,value,version) VALUES('v','a','d','内容',2);
        INSERT INTO chat_sessions (id,project_id,codex_anchor_id,title) VALUES ('c','default-project','a','題');
        INSERT INTO chat_session_pinned_codex (id,session_id,codex_entry_id,with_children,pin_source) VALUES ('p','c','a',1,'chat_mention');")?;
        let a = super::super::links::capture(conn, PROJECT, "codex-entry", "a", "j-a")?;
        let raw: String = conn.query_row("SELECT rows_json FROM trash_link_snapshots", [], |r| r.get(0))?;
        let rows = &serde_json::from_str::<Value>(&raw)?["rows"];
        for (kind, table) in [
            ("relation", "codex_relations"),
            ("dismissed", "codex_dismissed_relations"),
            ("tag", "codex_entry_tags"),
            ("quickPin", "codex_quick_pins"),
            ("scenePin", "scene_codex_pins"),
            ("participant", "event_participants"),
            ("foreshadow", "foreshadow_codex_links"),
            ("detail", "codex_detail_values"),
        ] {
            let mut stmt = conn.prepare(&format!("PRAGMA table_info({table})"))?;
            let columns = stmt.query_map([], |r| r.get::<_, String>(1))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            let row = rows[kind][0].as_object().expect("控え");
            assert_eq!(columns.len(), row.len(), "{table}");
            for column in columns {
                assert!(row.contains_key(&column), "{table}.{column}");
            }
        }
        assert_eq!(rows["spotlight"],json!([{"session_id":"c","with_children":1,"pin_source":"chat_mention"}]));
        assert_eq!(rows["anchor"],json!([{"session_id":"c"}]));
        conn.execute("DELETE FROM codex_entries WHERE id='a'",[])?;
        let b = super::super::links::capture(conn,PROJECT,"codex-entry","b","j-b")?;
        conn.execute("DELETE FROM codex_entries WHERE id='b'",[])?;
        Ok((a,b))
    })?;
    record(&db, "a", "codex-entry", "a", &a)?;
    record(&db, "b", "codex-entry", "b", &b)?;
    let right = restore(&db, restore_request("b"))?;
    assert!(right.broken_links.is_empty());
    let left = restore(&db, restore_request("a"))?;
    assert_eq!(
        serde_json::to_value(&left)?["skippedLinks"],
        json!([{"kind":"relation","reason":"occupied","count":1}])
    );
    let key = crate::codex_relation_keys::build_codex_relation_semantic_key(
        PROJECT,
        &right.new_id,
        &left.new_id,
        "custom",
        "directed",
        "仲 間",
        None,
    );
    let restored = db.execute(
        "SELECT semantic_key, category, category_source FROM codex_relations WHERE depth_hint=3",
        &[],
        "get",
    )?;
    assert_eq!(restored[0]["semantic_key"], key);
    assert_eq!(restored[0]["category"], "友人");
    assert_eq!(restored[0]["category_source"], "human");
    assert_eq!(count(&db, "SELECT count(*) FROM codex_relations")?, 1);
    assert_eq!(
        count(&db, "SELECT count(*) FROM codex_dismissed_relations")?,
        2
    );
    for sql in [
        "SELECT count(*) FROM codex_detail_values WHERE version=2 AND value='内容'",
        "SELECT count(*) FROM codex_quick_pins WHERE created_at='2025'",
        "SELECT count(*) FROM scene_codex_pins WHERE created_at='2025'",
        "SELECT count(*) FROM scene_codex_mentions WHERE source='relation' AND role='mentioned'",
        "SELECT count(*) FROM event_participants WHERE role='参加'",
        "SELECT count(*) FROM foreshadow_codex_links",
        "SELECT count(*) FROM codex_entry_tags",
        "SELECT count(*) FROM chat_session_pinned_codex p JOIN chat_sessions c ON p.session_id=c.id
          WHERE c.codex_anchor_id=p.codex_entry_id AND p.with_children=1 AND p.pin_source='chat_mention'",
    ] {
        assert_eq!(count(&db, sql)?, 1, "{sql}");
    }
    Ok(())
}

#[test]
fn 復元は今の参加とタグと起点を保ち同じ作品の相手だけに結ぶ() -> anyhow::Result<()> {
    let db = test_db();
    let capture = db.with_conn(|c| {
        c.execute_batch("INSERT INTO projects(id,title) VALUES('other','他');
        INSERT INTO codex_entries(id,project_id,type) VALUES('x','default-project','lore'),('other','default-project','lore');
        INSERT INTO codex_tags(id,project_id,name) VALUES ('first','default-project','青'),('second','default-project','赤');
        INSERT INTO codex_entry_tags VALUES ('x','first');
        INSERT INTO events(id,project_id) VALUES ('e','default-project');
        INSERT INTO event_participants VALUES('e','x','前');
        INSERT INTO chat_sessions(id,project_id,codex_anchor_id) VALUES ('busy','default-project','x'), ('away','default-project','x'), ('deleted','default-project','x');
        INSERT INTO chat_session_pinned_codex(id,session_id,codex_entry_id) VALUES ('p','deleted','x');")?;
        let receipt = super::super::links::capture(c,PROJECT,"codex-entry","x","j")?;
        c.execute_batch("DELETE FROM codex_entries WHERE id='x';
        DELETE FROM chat_sessions WHERE id='deleted';
        UPDATE chat_sessions SET project_id='other' WHERE id='away';
        UPDATE chat_sessions SET codex_anchor_id='other' WHERE id='busy';
        INSERT INTO codex_entries(id,project_id,type) VALUES('x','default-project','lore');
        INSERT INTO event_participants VALUES('e','x','今');
        INSERT INTO codex_entry_tags VALUES('x','second');")?;
        Ok(receipt)
    })?;
    let undo = |id: &str| {
        db.with_conn(|c| {
            super::super::links::undo(
                c,
                PROJECT,
                "codex-entry",
                id,
                "j",
                capture["receiptId"].as_str(),
            )
        })
    };
    assert!(undo("other")?.expired);
    let result = undo("x")?;
    assert_eq!(result.skipped.iter().map(|s| s.count).sum::<usize>(), 5);
    assert_eq!(
        count(
            &db,
            "SELECT count(*) FROM event_participants WHERE role='今'"
        )?,
        1
    );
    assert_eq!(
        count(
            &db,
            "SELECT count(*) FROM codex_entry_tags WHERE entry_id='x'"
        )?,
        2
    );
    assert_eq!(
        count(
            &db,
            "SELECT json_array_length(tags_cache) FROM codex_entries WHERE id='x'"
        )?,
        2
    );
    assert_eq!(
        count(
            &db,
            "SELECT count(*) FROM chat_sessions WHERE codex_anchor_id='x' OR id='deleted'"
        )?,
        0
    );
    assert_eq!(
        count(
            &db,
            "SELECT count(*) FROM chat_sessions WHERE codex_anchor_id='other'"
        )?,
        1
    );
    Ok(())
}

#[test]
fn 開示の二つの欄を別々に調べて空の欄だけに書く() -> anyhow::Result<()> {
    let db = test_db();
    let receipt = db.with_conn(|c| {
        c.execute_batch("INSERT INTO tree_nodes(id,project_id,node_type) VALUES('s','default-project','scene'),('next','default-project','scene');
            INSERT INTO events(id,project_id,reveal_scene_id,author_reveal_scene_id) VALUES
            ('e','default-project','s','s'),('other','default-project','s','s'),('absent','default-project','s','s');")?;
        let receipt = super::super::links::capture(c,PROJECT,"scene","s","j")?;
        let raw: String = c.query_row("SELECT rows_json FROM trash_link_snapshots", [],|r| r.get(0))?;
        let rows = &serde_json::from_str::<Value>(&raw)?["rows"];
        for key in ["reveal", "authorReveal"] {
            let fields = rows[key].as_array().expect("開示");
            assert_eq!(fields.len(), 3);
            for row in fields {
                assert_eq!(row.as_object().expect("欄").len(), 1);
                assert!(row["event_id"].is_string());
            }
        }
        c.execute_batch("DELETE FROM tree_nodes WHERE id='s';
        UPDATE events SET reveal_scene_id='next' WHERE id='e';
        UPDATE events SET author_reveal_scene_id='next' WHERE id='other';
        DELETE FROM events WHERE id='absent';")?;
        Ok(receipt)
    })?;
    record(&db, "trash", "scene", "s", &receipt)?;
    let result = restore(&db, restore_request("trash"))?;
    assert!(result.broken_links.is_empty(), "{:?}", result.broken_links);
    assert_eq!(
        result.skipped_links.iter().map(|s| s.count).sum::<usize>(),
        4
    );
    let rows = db.execute(
        "SELECT reveal_scene_id,author_reveal_scene_id FROM events ORDER BY id",
        &[],
        "all",
    )?;
    assert_eq!(rows[0]["reveal_scene_id"], "next");
    assert_eq!(rows[0]["author_reveal_scene_id"], result.new_id);
    assert_eq!(rows[1]["reveal_scene_id"], result.new_id);
    assert_eq!(rows[1]["author_reveal_scene_id"], "next");
    assert_eq!(
        count(&db, "SELECT count(*) FROM events WHERE id='absent'")?,
        0
    );
    Ok(())
}

#[test]
fn 作品が異なる参加と関係は件数だけを控える() -> anyhow::Result<()> {
    let db = test_db();
    let receipt = db.with_conn(|c| {
        c.execute_batch(
            "INSERT INTO projects(id,title) VALUES('other','他');
             INSERT INTO codex_entries(id,project_id,type) VALUES('x','default-project','lore'),('y','default-project','lore');
             INSERT INTO events(id,project_id) VALUES ('e','other');
             INSERT INTO event_participants VALUES('e','x','別作品の指定');
             INSERT INTO codex_relations(id,project_id,from_codex_id,to_codex_id,label)
             VALUES ('edge','other','x','y','別作品の指定');",
        )?;
        let receipt = super::super::links::capture(c, PROJECT, "codex-entry", "x", "j")?;
        let raw:String = c.query_row("SELECT rows_json FROM trash_link_snapshots", [], |r|r.get(0))?;
        assert!(!raw.contains("別作品の指定"));
        c.execute("DELETE FROM codex_entries WHERE id='x'", [])?;
        Ok(receipt)
    })?;
    record(&db, "trash", "codex-entry", "x", &receipt)?;
    let result = restore(&db, restore_request("trash"))?;
    assert_eq!(result.skipped_links.len(), 2);
    assert!(result
        .skipped_links
        .iter()
        .all(|row| row.reason == "mismatch" && row.count == 1));
    Ok(())
}

#[test]
fn 作者の指定は控えた形のままの開示先だけに書く() -> anyhow::Result<()> {
    let db = test_db();
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO events(id, project_id) VALUES ('e',?1)",
            [PROJECT],
        )?;
        Ok(())
    })?;
    for (item, raw) in [
        ("binary", ""),
        ("invalid", "{"),
        (
            "extra",
            r#"{"rows":{"authorReveal":[{"event_id":"e","confirmed":true}]},"unreadable":{}}"#,
        ),
    ] {
        let receipt = db.with_conn(|conn| {
            let receipt = super::super::links::capture(conn, PROJECT, "scene", "s", item)?;
            conn.execute(
                "UPDATE trash_link_snapshots SET rows_json=CASE WHEN ?1='' THEN x'FF' ELSE ?1 END WHERE journal_id=?2",
                [raw, item],
            )?;
            Ok(receipt)
        })?;
        record(&db, item, "scene", "s", &receipt)?;
        let result = restore(&db, restore_request(item))?;
        assert_eq!(result.skipped_links[0].reason, "unreadable");
        assert_eq!(
            count(
                &db,
                "SELECT count(*) FROM events WHERE author_reveal_scene_id IS NOT NULL"
            )?,
            0
        );
    }
    Ok(())
}

#[test]
fn 書き込みが完了するまで記録と控えを一緒に保つ() -> anyhow::Result<()> {
    let db = test_db();
    let receipt = db.with_conn(|c| {
        c.execute_batch("INSERT INTO snippets (id,project_id) VALUES ('s','default-project');
            INSERT INTO codex_tags(id,project_id,name) VALUES ('t','default-project','赤');
            INSERT INTO snippet_entry_tags VALUES ('s','t');")?;
        let receipt = super::super::links::capture(c,PROJECT,"snippet","s","j")?;
        let raw:String = c.query_row("SELECT rows_json FROM trash_link_snapshots",[],|r|r.get(0))?;
        let mut stmt = c.prepare("PRAGMA table_info(snippet_entry_tags)")?;
        let cols = stmt.query_map([],|r|r.get::<_,String>(1))?.collect::<rusqlite::Result<Vec<_>>>()?;
        let rows = serde_json::from_str::<Value>(&raw)?;
        for col in cols {assert!(rows["rows"]["tag"][0].get(col).is_some());}
        c.execute_batch("DELETE FROM snippets WHERE id='s';
        CREATE TRIGGER reject_tag BEFORE INSERT ON snippet_entry_tags BEGIN SELECT RAISE(ABORT,'reject'); END;")?;
        Ok(receipt)
    })?;
    record(&db, "trash", "snippet", "s", &receipt)?;
    assert!(restore(&db, restore_request("trash")).is_err());
    for (table, n) in [
        ("snippets", 0),
        ("trash_link_snapshots", 1),
        ("trash_items", 1),
        ("trash_restored_ids", 0),
    ] {
        assert_eq!(
            count(&db, &format!("SELECT count(*) FROM {table}"))?,
            n,
            "{table}"
        );
    }
    delete(&db, "trash".to_string())?;
    assert_eq!(count(&db, "SELECT count(*) FROM trash_link_snapshots")?, 0);
    Ok(())
}

#[test]
fn 空の控えを記録に結び復元に使った受け取りを記す() -> anyhow::Result<()> {
    let db = test_db();
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO trash_link_snapshots
             (receipt_id,project_id,kind,original_id,journal_id,rows_json,created_at)
             VALUES ('receipt',?1,'snippet','old','journal','{\"rows\":{},\"unreadable\":{},\"unsaved\":{}}',datetime('now'))",
            [PROJECT],
        )?;
        Ok(())
    })?;
    let mut request = serde_json::to_value(structure_payload(
        "trash",
        "snippet",
        json!({"title":"メモ", "originalId":"old", "tags":"[]"}),
    ))?;
    request["linkReceiptId"] = json!("receipt");
    create(&db, serde_json::from_value(request.clone())?)?;
    create(&db, serde_json::from_value(request.clone())?)?;
    request["id"] = json!("another");
    assert!(create(&db, serde_json::from_value(request)?).is_err());
    let result = restore(&db, restore_request("trash"))?;
    assert!(result.broken_links.is_empty());
    assert_eq!(restore(&db, restore_request("trash"))?, result);
    db.with_conn(|conn| {
        assert_eq!(
            conn.query_row("SELECT count(*) FROM trash_link_snapshots", [], |r| r
                .get::<_, i64>(0))?,
            0
        );
        assert_eq!(
            conn.query_row(
                "SELECT new_id FROM trash_restored_ids WHERE receipt_id='receipt'",
                [],
                |r| r.get::<_, String>(0)
            )?,
            result.new_id
        );
        Ok(())
    })
}
#[test]
fn 取り消しで控えが使われた後の記録は紐づけなしで作る() -> anyhow::Result<()> {
    let db = test_db();
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO snippets (id, project_id) VALUES ('s',?1)",
            [PROJECT],
        )?;
        Ok(())
    })?;
    let payload = serde_json::from_value(json!({
        "projectId":PROJECT, "requestId":"del", "eventUid":"uid", "sessionId":"session",
        "authorityRoute":"human-direct", "caller":"human-ui", "origin":"human",
        "controls":["runtime-policy","actor-context","typed-writer","occ","change-event","change-feed"],
        "snippetId":"s", "baseVersion":0, "collectLinks":true
    }))?;
    let deleted = crate::snippet_writes::delete(&db, payload)?;
    let receipt = &deleted["linkSnapshot"];
    db.with_conn(|conn| {
        let journal: String =
            conn.query_row("SELECT journal_id FROM trash_link_snapshots", [], |r| {
                r.get(0)
            })?;
        conn.execute(
            "INSERT INTO snippets (id, project_id) VALUES ('s',?1)",
            [PROJECT],
        )?;
        super::super::links::undo(
            conn,
            PROJECT,
            "snippet",
            "s",
            &journal,
            receipt["receiptId"].as_str(),
        )?;
        Ok(())
    })?;
    assert_eq!(count(&db, "SELECT count(*) FROM trash_link_snapshots")?, 0);
    assert!(record(&db, "wrong", "snippet", "other", receipt).is_err());
    assert!(record(&db, "wrong", "codex-entry", "s", receipt).is_err());
    assert!(record(&db, "wrong", "snippet", "s", &json!({"receiptId":"other"})).is_err());
    record(&db, "late", "snippet", "s", receipt)?;
    assert_eq!(
        restore(&db, restore_request("late"))?.broken_links,
        ["linksNotSaved"]
    );
    Ok(())
}

#[test]
fn 相手の行を読めなくても項目は戻し読めた相手だけに結ぶ() -> anyhow::Result<()> {
    let db = test_db();
    let receipt = db.with_conn(|c| {
        c.execute_batch("INSERT INTO codex_entries(id,project_id,type) VALUES('x','default-project','lore');
        INSERT INTO events(id,project_id) VALUES ('ok','default-project'),('bad','default-project');
        INSERT INTO event_participants VALUES('ok','x','参加'),('bad','x','参加');
        INSERT INTO foreshadows(id,project_id,title,created_at,updated_at) VALUES ('f','default-project','伏線',0,0);
        INSERT INTO foreshadow_codex_links VALUES ('f','x');")?;
        let receipt = super::super::links::capture(c,PROJECT,"codex-entry","x","j")?;
        c.execute_batch("DELETE FROM codex_entries WHERE id='x';
        UPDATE events SET title=x'ff' WHERE id='bad';
        UPDATE foreshadows SET title=x'00' WHERE id='f';")?;
        Ok(receipt)
    })?;
    record(&db, "item", "codex-entry", "x", &receipt)?;
    let result = restore(&db, restore_request("item"))?;
    assert_eq!(
        count(
            &db,
            "SELECT count(*) FROM codex_entries WHERE id='restored-codex-entry:item'"
        )?,
        1
    );
    assert_eq!(
        count(
            &db,
            "SELECT count(*) FROM event_participants WHERE event_id='ok'"
        )?,
        1
    );
    assert_eq!(count(&db, "SELECT count(*) FROM event_participants")?, 1);
    assert_eq!(
        count(&db, "SELECT count(*) FROM foreshadow_codex_links")?,
        0
    );
    assert_eq!(
        serde_json::to_value(result)?["skippedLinks"],
        json!([
            {"kind":"foreshadow","reason":"unreadable","count":1},
            {"kind":"participant","reason":"unreadable","count":1}
        ])
    );
    Ok(())
}

#[test]
fn 開示の相手を読めなくても場面は戻し読めた欄だけに書く() -> anyhow::Result<()> {
    let db = test_db();
    let receipt = db.with_conn(|c| {
        c.execute_batch("INSERT INTO tree_nodes(id,project_id,node_type) VALUES('old-scene','default-project','scene');
        INSERT INTO events(id,project_id,reveal_scene_id) VALUES
        ('ok','default-project','old-scene'),('bad','default-project','old-scene');")?;
        let receipt = super::super::links::capture(c,PROJECT,"scene","old-scene","j")?;
        c.execute_batch("DELETE FROM tree_nodes WHERE id='old-scene';
        UPDATE events SET title=x'ff' WHERE id='bad';")?;
        Ok(receipt)
    })?;
    let mut request = serde_json::to_value(scene_structure_payload("item"))?;
    request["linkReceiptId"] = receipt["receiptId"].clone();
    create(&db, serde_json::from_value(request)?)?;
    let result = restore(&db, restore_request("item"))?;
    assert_eq!(
        count(
            &db,
            "SELECT count(*) FROM tree_nodes WHERE id='restored-scene:item'"
        )?,
        1
    );
    assert_eq!(
        count(
            &db,
            "SELECT count(*) FROM events WHERE id='ok' AND reveal_scene_id='restored-scene:item'"
        )?,
        1
    );
    assert_eq!(
        count(
            &db,
            "SELECT count(*) FROM events WHERE id='bad' AND reveal_scene_id IS NOT NULL"
        )?,
        0
    );
    assert_eq!(
        serde_json::to_value(result)?["skippedLinks"],
        json!([{"kind":"reveal","reason":"unreadable","count":1}])
    );
    Ok(())
}

#[test]
fn 相手の読み取り以外の失敗は復元全体を巻き戻す() -> anyhow::Result<()> {
    let db = test_db();
    let receipt = db.with_conn(|c| {
        c.execute_batch("INSERT INTO codex_entries(id,project_id,type) VALUES('x','default-project','lore');
        INSERT INTO foreshadows(id,project_id,title,created_at,updated_at) VALUES ('f','default-project','伏線',0,0);
        INSERT INTO foreshadow_codex_links VALUES ('f','x');")?;
        let receipt = super::super::links::capture(c, PROJECT, "codex-entry", "x", "j")?;
        c.execute_batch(
            "DELETE FROM codex_entries WHERE id='x'; DROP TABLE foreshadow_payoffs;",
        )?;
        Ok(receipt)
    })?;
    record(&db, "item", "codex-entry", "x", &receipt)?;
    assert!(restore(&db, restore_request("item")).is_err());
    assert_eq!(count(&db, "SELECT count(*) FROM codex_entries")?, 0);
    assert_eq!(count(&db, "SELECT count(*) FROM trash_items")?, 1);
    Ok(())
}

#[test]
fn 紐づけの書込みに失敗した復元は全体を巻き戻す() -> anyhow::Result<()> {
    let db = test_db();
    let receipt = db.with_conn(|c| {
        c.execute_batch(
            "INSERT INTO codex_entries(id,project_id,type) VALUES('x','default-project','lore');
        INSERT INTO events(id,project_id) VALUES ('e','default-project');
        INSERT INTO event_participants VALUES('e','x','参加');",
        )?;
        let receipt = super::super::links::capture(c, PROJECT, "codex-entry", "x", "j")?;
        c.execute_batch(
            "DELETE FROM codex_entries WHERE id='x';
        CREATE TRIGGER refuse_participant BEFORE INSERT ON event_participants
        BEGIN SELECT RAISE(ABORT, 'refused'); END;",
        )?;
        Ok(receipt)
    })?;
    record(&db, "item", "codex-entry", "x", &receipt)?;
    assert!(restore(&db, restore_request("item")).is_err());
    assert_eq!(count(&db, "SELECT count(*) FROM codex_entries")?, 0);
    assert_eq!(count(&db, "SELECT count(*) FROM trash_items")?, 1);
    Ok(())
}

#[test]
fn 残っている原本で外した固定は写しに結ばず件数で知らせる() -> anyhow::Result<()> {
    for (keep, contexts) in [(false, "always"), (false, "suppress"), (true, "always")] {
        let db = test_db();
        let receipt = db.with_conn(|c| {
            c.execute_batch(
                "INSERT INTO codex_entries(id,project_id,type) VALUES('x','default-project','lore');
                 INSERT INTO tree_nodes(id,project_id,node_type) VALUES('s','default-project','scene');
                 INSERT INTO chat_sessions(id,project_id) VALUES ('pinned','default-project');
                 INSERT INTO chat_sessions(id,project_id,codex_anchor_id) VALUES ('anchored','default-project','x');
                 INSERT INTO chat_session_pinned_codex(id,session_id,codex_entry_id) VALUES ('p','pinned','x');
                 INSERT INTO scene_codex_pins(scene_id,entry_id,created_at) VALUES ('s','x','t');
                 INSERT INTO codex_quick_pins(entry_id,created_at) VALUES ('x','t');",
            )?;
            let receipt = super::super::links::capture(c, PROJECT, "codex-entry", "x", "j")?;
            c.execute("DELETE FROM codex_entries WHERE id='x'", [])?;
            Ok(receipt)
        })?;
        let mut request = serde_json::to_value(structure_payload(
            "item",
            "codex-entry",
            json!({"originalId":"x","name":"項目","category":"lore","contextMode":"always","body":"{}"}),
        ))?;
        request["linkReceiptId"] = receipt["receiptId"].clone();
        create(&db, serde_json::from_value(request)?)?;
        // 原本は戻っていて、作者は固定を外している（keep の時は固定も戻っている）。
        db.with_conn(|c| {
            c.execute(
                "INSERT INTO codex_entries(id,project_id,type,context_mode) VALUES('x','default-project','lore',?1)",
                [contexts],
            )?;
            if keep {
                c.execute_batch(
                    "INSERT INTO chat_session_pinned_codex(id,session_id,codex_entry_id) VALUES ('p','pinned','x');
                     INSERT INTO scene_codex_pins(scene_id,entry_id,created_at) VALUES ('s','x','t');
                     INSERT INTO codex_quick_pins(entry_id,created_at) VALUES ('x','t');",
                )?;
            }
            Ok(())
        })?;
        let result = restore(&db, restore_request("item"))?;
        let id = result.new_id.clone();
        let bound = count(
            &db,
            &format!(
                "SELECT (SELECT count(*) FROM chat_session_pinned_codex WHERE codex_entry_id='{id}')
                      + (SELECT count(*) FROM scene_codex_pins WHERE entry_id='{id}')
                      + (SELECT count(*) FROM codex_quick_pins WHERE entry_id='{id}')
                      + (SELECT count(*) FROM chat_sessions WHERE codex_anchor_id='{id}')"
            ),
        )?;
        let skipped: Vec<_> = result
            .skipped_links
            .iter()
            .map(|link| (link.kind.as_str(), link.reason.as_str(), link.count))
            .collect();
        if keep {
            assert_eq!(bound, 3);
            assert_eq!(skipped, [("anchor", "notRestored", 1)]);
        } else {
            assert_eq!(bound, 0);
            assert_eq!(
                skipped,
                [
                    ("anchor", "notRestored", 1),
                    ("quickPin", "notRestored", 1),
                    ("scenePin", "notRestored", 1),
                    ("spotlight", "notRestored", 1),
                ]
            );
        }
    }
    Ok(())
}

#[test]
fn 復元は控えの参加者のうち元の項目のものだけを書く() -> anyhow::Result<()> {
    let db = test_db();
    db.with_conn(|conn| {
        conn.execute_batch("INSERT INTO codex_entries(id,project_id,type) VALUES ('a','default-project','lore'), ('z','default-project','lore');
        INSERT INTO events(id,project_id) VALUES ('e','default-project'), ('e2','default-project');
        INSERT INTO event_participants VALUES ('e','a','参加');")?;
        Ok(())
    })?;
    let receipt = db.with_conn(|conn| {
        let receipt = super::super::links::capture(conn, PROJECT, "codex-entry", "a", "j-a")?;
        // 控えに、別の項目 z の参加者を、a が参加していない出来事 e2 へ書き足す。元の項目 a の復元は、これを書いてはならない。
        let raw: String = conn.query_row("SELECT rows_json FROM trash_link_snapshots", [], |r| r.get(0))?;
        let mut doc: Value = serde_json::from_str(&raw)?;
        doc["rows"]["participant"]
            .as_array_mut()
            .expect("participant rows")
            .push(json!({"event_id":"e2","codex_entry_id":"z","role":"外"}));
        conn.execute("UPDATE trash_link_snapshots SET rows_json=?1", [doc.to_string()])?;
        conn.execute("DELETE FROM codex_entries WHERE id='a'", [])?;
        Ok(receipt)
    })?;
    record(&db, "a", "codex-entry", "a", &receipt)?;
    let restored = restore(&db, restore_request("a"))?;
    assert_eq!(
        serde_json::to_value(&restored)?["skippedLinks"],
        json!([{"kind":"participant","reason":"unreadable","count":1}])
    );
    assert_eq!(
        count(&db, "SELECT count(*) FROM event_participants WHERE event_id='e2'")?,
        0
    );
    assert_eq!(
        count(&db, "SELECT count(*) FROM event_participants WHERE codex_entry_id='z'")?,
        0
    );
    assert_eq!(
        count(&db, &format!("SELECT count(*) FROM event_participants WHERE codex_entry_id='{}' AND role='参加'", restored.new_id))?,
        1
    );
    Ok(())
}

fn scene_sql(db: &Database, sql: &str) -> anyhow::Result<()> {
    db.with_conn(|conn| Ok(conn.execute_batch(sql)?))
}

fn delete_scene(db: &Database, id: &str) -> anyhow::Result<Value> {
    let request = json!({
        "projectId":PROJECT, "nodeId":id, "sessionId":"session", "collectLinks":true,
        "requestId":format!("delete:{id}"), "eventUid":format!("delete-event:{id}"), "origin":"human",
        "authorityRoute":"human-direct", "caller":"human-ui",
        "controls":["runtime-policy","actor-context","typed-writer","occ","change-event","change-feed"]
    });
    crate::domain_writes::tree_node_delete_wire_with_authority(
        db,
        serde_json::from_value(request.clone())?,
        Some(serde_json::from_value(request)?),
    )
}

fn scene_record(before: &str) -> anyhow::Result<Database> {
    let db = test_db();
    scene_sql(&db, "INSERT INTO projects(id,title) VALUES ('other','他');
        INSERT INTO tree_nodes(id,project_id,node_type) VALUES ('s','default-project','scene');
        INSERT INTO labels(id,project_id,name,color,sort_order,created_at) VALUES
            ('l1','default-project','赤','#f00',1.5,'t1'),('l2','default-project','白','#fff',2.5,'t2');
        INSERT INTO tree_node_labels VALUES ('s','l1'),('s','l2');
        INSERT INTO codex_entries(id,project_id,type) VALUES
            ('a','default-project','lore'),('b','default-project','character');
        INSERT INTO scene_codex_pins VALUES ('s','a','p1'),('s','b','p2');")?;
    scene_sql(&db, before)?;
    let deleted = delete_scene(&db, "s")?;
    let receipt = &deleted["sceneLinkSnapshots"][0];
    assert_eq!(receipt["count"], 4);
    record(&db, "item", "scene", "s", receipt)?;
    Ok(db)
}

fn trash_planned_scene() -> anyhow::Result<(Database, Value)> {
    let db = test_db();
    scene_sql(&db,
        "INSERT INTO tree_nodes(id,project_id,node_type) VALUES ('s','default-project','scene');
         INSERT INTO plot_threads(id,project_id,name,sort_order) VALUES ('t','default-project','T','a');
         INSERT INTO plot_thread_plans(id,thread_id,after_node_id,note,sort_order,version)
         VALUES ('p','t','s','memo','a',3);",
    )?;
    let deleted = delete_scene(&db, "s")?;
    record(&db, "item", "scene", "s", &deleted["sceneLinkSnapshots"][0])?;
    Ok((db, deleted))
}

fn assert_plan(db: &Database, scene: Option<&str>, note: &str, version: i64) -> anyhow::Result<()> {
    let rows = db.execute(
        "SELECT id,thread_id,after_node_id,note,version FROM plot_thread_plans", &[], "all",
    )?;
    assert_eq!(json!(rows), json!([{
        "id":"p", "thread_id":"t", "after_node_id":scene, "note":note, "version":version
    }]));
    Ok(())
}

#[test]
fn plot_thread_plan_survives_scene_trash_and_restores_position() -> anyhow::Result<()> {
    let (db, _) = trash_planned_scene()?;
    assert_plan(&db, None, "memo", 3)?;
    let restored = restore(&db, restore_request("item"))?;
    assert_ne!(restored.new_id, "s");
    assert!(restored.skipped_links.is_empty());
    assert_plan(&db, Some(&restored.new_id), "memo", 4)
}

#[test]
fn plot_thread_plan_capture_precedes_set_null_without_version_change() -> anyhow::Result<()> {
    let (db, deleted) = trash_planned_scene()?;
    assert_plan(&db, None, "memo", 3)?;
    assert_eq!(deleted["sceneLinkSnapshots"][0]["count"], 1);
    let raw: String = db.with_conn(|conn| {
        Ok(conn.query_row("SELECT rows_json FROM trash_link_snapshots", [], |r| r.get(0))?)
    })?;
    assert_eq!(serde_json::from_str::<Value>(&raw)?["rows"]["planPosition"],
        json!([{"plan_id":"p", "thread_id":"t", "after_node_id":"s", "version":3}]));
    Ok(())
}

#[test]
fn plot_thread_plan_keeps_new_position() -> anyhow::Result<()> {
    for version in [4, 3] {
        let (db, _) = trash_planned_scene()?;
        scene_sql(&db, "INSERT INTO tree_nodes(id,project_id,node_type) VALUES ('next','default-project','scene')")?;
        db.with_conn(|conn| {
            Ok(conn.execute("UPDATE plot_thread_plans SET after_node_id='next',version=?1", [version])?)
        })?;
        assert!(restore(&db, restore_request("item"))?.skipped_links.is_empty());
        assert_plan(&db, Some("next"), "memo", version)?;
    }
    Ok(())
}

#[test]
fn plot_thread_plan_stays_unplaced_after_note_edit() -> anyhow::Result<()> {
    let (db, _) = trash_planned_scene()?;
    crate::plot_threads::plans::update(
        &db,
        PROJECT,
        &serde_json::from_value(json!({"id":"p","threadId":"t","note":"edited","sortOrder":"a"}))?,
        3,
        &serde_json::from_value(json!({
            "requestId":"edit", "eventUid":"edit-event", "origin":"human",
            "authorityRoute":"human-direct", "caller":"human-ui",
            "controls":["runtime-policy","actor-context","typed-writer","occ","change-event","change-feed"]
        }))?,
    )?;
    assert!(restore(&db, restore_request("item"))?.skipped_links.is_empty());
    assert_plan(&db, None, "edited", 4)
}

#[test]
fn plot_thread_plan_deletion_is_not_a_skipped_link() -> anyhow::Result<()> {
    let (db, _) = trash_planned_scene()?;
    scene_sql(&db, "DELETE FROM plot_thread_plans WHERE id='p'")?;
    assert!(restore(&db, restore_request("item"))?.skipped_links.is_empty());
    assert_eq!(count(&db, "SELECT count(*) FROM plot_thread_plans")?, 0);
    Ok(())
}

#[test]
fn plot_thread_plan_ignores_unrelated_scene_creation() -> anyhow::Result<()> {
    let (db, _) = trash_planned_scene()?;
    scene_sql(&db, "INSERT INTO tree_nodes(id,project_id,node_type) VALUES ('next','default-project','scene')")?;
    assert_plan(&db, None, "memo", 3)
}

#[test]
fn plot_thread_plan_undo_restores_original_position_only_once() -> anyhow::Result<()> {
    let (db, deleted) = trash_planned_scene()?;
    super::notices::undo_scene(&db, &deleted)?;
    assert_plan(&db, Some("s"), "memo", 4)?;
    assert!(restore(&db, restore_request("item"))?.skipped_links.is_empty());
    assert_plan(&db, Some("s"), "memo", 4)
}

#[test]
fn plot_thread_plan_legacy_snapshot_restores_scene_without_position() -> anyhow::Result<()> {
    let (db, _) = trash_planned_scene()?;
    scene_sql(&db, "UPDATE trash_link_snapshots SET rows_json=json_remove(rows_json,'$.rows.planPosition')")?;
    let restored = restore(&db, restore_request("item"))?;
    assert!(restored.skipped_links.is_empty());
    assert_eq!(count(&db, "SELECT count(*) FROM tree_nodes WHERE node_type='scene'")?, 1);
    assert_plan(&db, None, "memo", 3)
}

#[test]
fn plot_thread_plan_rejects_a_snapshot_for_another_scene() -> anyhow::Result<()> {
    let (db, _) = trash_planned_scene()?;
    scene_sql(&db, "UPDATE trash_link_snapshots SET rows_json=json_set(rows_json,
        '$.rows.planPosition[0].after_node_id','another')")?;
    let restored = restore(&db, restore_request("item"))?;
    assert_eq!(serde_json::to_value(restored)?["skippedLinks"],
        json!([{"kind":"plot","reason":"unreadable","count":1}]));
    assert_plan(&db, None, "memo", 3)
}

#[test]
fn plot_thread_plan_rejects_a_thread_from_another_project() -> anyhow::Result<()> {
    let (db, _) = trash_planned_scene()?;
    scene_sql(&db, "INSERT INTO projects(id,title) VALUES ('other','他');
        UPDATE plot_threads SET project_id='other' WHERE id='t'")?;
    let restored = restore(&db, restore_request("item"))?;
    assert_eq!(serde_json::to_value(restored)?["skippedLinks"],
        json!([{"kind":"plot","reason":"mismatch","count":1}]));
    assert_plan(&db, None, "memo", 3)
}

#[test]
fn 場面のラベルとピンの全列を控えて新しい番号に一度だけ結ぶ() -> anyhow::Result<()> {
    let db = scene_record("")?;
    db.with_conn(|conn| {
        let raw: String = conn.query_row("SELECT rows_json FROM trash_link_snapshots", [], |r| r.get(0))?;
        let rows = &serde_json::from_str::<Value>(&raw)?["rows"];
        for (kind, table) in [
            ("label", "tree_node_labels"),
            ("label", "labels"),
            ("scenePin", "scene_codex_pins"),
        ] {
            let mut stmt = conn.prepare(&format!("PRAGMA table_info({table})"))?;
            let saved = rows[kind].as_array().expect("控え");
            assert_eq!(saved.len(), 2);
            for column in stmt.query_map([], |r| r.get::<_, String>(1))? {
                let column = column?;
                assert!(saved.iter().all(|r| r.get(&column).is_some()), "{table}.{column}");
            }
        }
        for (label, name, color, order, created) in [
            ("l1", "赤", "#f00", 1.5, "t1"),
            ("l2", "白", "#fff", 2.5, "t2"),
        ] {
            assert!(rows["label"].as_array().expect("ラベル").contains(&json!({
                "node_id":"s", "label_id":label, "id":label, "project_id":PROJECT,
                "name":name, "color":color, "sort_order":order, "created_at":created
            })));
        }
        Ok(())
    })?;
    scene_sql(&db, "CREATE TRIGGER check_scene BEFORE INSERT ON tree_node_labels
        WHEN NOT EXISTS (SELECT 1 FROM trash_restored_ids WHERE kind='scene'
            AND project_id='default-project' AND original_id='s' AND new_id=NEW.node_id)
        BEGIN SELECT RAISE(ABORT,'scene mapping'); END;")?;
    let first = restore(&db, restore_request("item"))?;
    assert!(first.skipped_links.is_empty(), "{:?}", first.skipped_links);
    assert_eq!(restore(&db, restore_request("item"))?.new_id, first.new_id);
    assert_eq!(count(&db, "SELECT COUNT(*) FROM trash_restored_ids WHERE kind='scene'
        AND original_id='s' AND new_id='restored-scene:item' AND wrote_links=0")?, 1);
    assert_eq!(json!(db.execute("SELECT * FROM tree_node_labels ORDER BY label_id", &[], "all")?),
        json!([{"node_id":first.new_id,"label_id":"l1"},{"node_id":first.new_id,"label_id":"l2"}]));
    assert_eq!(json!(db.execute("SELECT * FROM scene_codex_pins ORDER BY entry_id", &[], "all")?),
        json!([{"scene_id":first.new_id,"entry_id":"a","created_at":"p1"},
               {"scene_id":first.new_id,"entry_id":"b","created_at":"p2"}]));
    let patch = json!({
        "projectId": PROJECT, "nodeId": first.new_id, "requestId":"edit", "sessionId":"session",
        "eventUid":"edit-event", "origin":"human", "authorityRoute":"human-direct", "caller":"human-ui",
        "controls":["runtime-policy","actor-context","typed-writer","occ","change-event","change-feed"],
        "patch":{"title":"編集"}, "baseVersion":count(&db, "SELECT version FROM tree_nodes")?,
        "bumpVersion":true, "updatedAt":chrono::Utc::now().to_rfc3339(),
        "canonicalPayload":{"fields":["title"]}
    });
    crate::domain_writes::tree_node_patch_with_authority(
        &db,
        serde_json::from_value(patch.clone())?,
        Some(serde_json::from_value(patch)?),
    )?;
    assert_eq!(delete_scene(&db, &first.new_id)?["sceneLinkSnapshots"][0]["count"], 4);
    Ok(())
}

#[test]
fn 場面のラベルとピンは相手の有無と作品を復元時にも調べる() -> anyhow::Result<()> {
    let db = scene_record("")?;
    scene_sql(&db, "DELETE FROM labels WHERE id='l1'; DELETE FROM codex_entries WHERE id='a';
        UPDATE labels SET project_id='other' WHERE id='l2';
        UPDATE codex_entries SET project_id='other' WHERE id='b';
        INSERT INTO labels(id,project_id,name,color) VALUES
            ('new','default-project','赤','#000'),('next','default-project','白','#000');")?;
    let result = restore(&db, restore_request("item"))?;
    assert_eq!(result.skipped_links.len(), 4);
    for kind in ["label", "scenePin"] {
        for reason in ["missing", "mismatch"] {
            assert!(result.skipped_links.iter().any(|s| {
                s.kind == kind && s.reason == reason && s.count == 1
            }));
        }
    }
    assert_eq!(count(&db, "SELECT COUNT(*) FROM tree_node_labels")?, 0);
    assert_eq!(count(&db, "SELECT COUNT(*) FROM scene_codex_pins")?, 0);
    Ok(())
}

#[test]
fn 場面の別作品のラベルとピンは採取時に件数だけを記す() -> anyhow::Result<()> {
    let db = scene_record(
        "UPDATE labels SET project_id='other'; UPDATE codex_entries SET project_id='other';",
    )?;
    assert_eq!(count(&db, "SELECT COUNT(*) FROM trash_link_snapshots WHERE
        rows_json LIKE '%#f00%' OR rows_json LIKE '%p1%'")?, 0);
    scene_sql(
        &db,
        "UPDATE labels SET project_id='default-project'; UPDATE codex_entries SET project_id='default-project';",
    )?;
    let result = restore(&db, restore_request("item"))?;
    assert_eq!(serde_json::to_value(result)?["skippedLinks"], json!([
        {"kind":"label","reason":"mismatch","count":2},
        {"kind":"scenePin","reason":"mismatch","count":2}
    ]));
    Ok(())
}

#[test]
fn 場面のラベルは改名されても元の番号に結び同名の別番号には結ばない() -> anyhow::Result<()> {
    let db = scene_record("")?;
    scene_sql(&db, "UPDATE labels SET name='青' WHERE id='l1';
        INSERT INTO labels(id,project_id,name,color) VALUES ('new','default-project','赤','#123');
        CREATE TRIGGER linked AFTER INSERT ON tree_nodes BEGIN
            INSERT INTO tree_node_labels VALUES (NEW.id,'l2');
            INSERT INTO scene_codex_pins VALUES (NEW.id,'a','current');
        END;")?;
    let result = restore(&db, restore_request("item"))?;
    assert_eq!(serde_json::to_value(result)?["skippedLinks"], json!([
        {"kind":"label","reason":"occupied","count":1},
        {"kind":"scenePin","reason":"occupied","count":1}
    ]));
    assert_eq!(count(&db, "SELECT COUNT(*) FROM tree_node_labels WHERE label_id='l1'")?, 1);
    assert_eq!(count(&db, "SELECT COUNT(*) FROM tree_node_labels WHERE label_id='new'")?, 0);
    assert_eq!(count(&db, "SELECT COUNT(*) FROM labels WHERE id='new' AND color='#123'")?, 1);
    assert_eq!(
        count(&db, "SELECT COUNT(*) FROM scene_codex_pins WHERE entry_id='a' AND created_at='current'")?,
        1
    );
    Ok(())
}

#[test]
fn 場面のラベルが消えていれば結ばず戻せなかった件数に入る() -> anyhow::Result<()> {
    let db = scene_record("")?;
    scene_sql(&db, "DELETE FROM labels WHERE id='l1';")?;
    let result = restore(&db, restore_request("item"))?;
    assert_eq!(serde_json::to_value(result)?["skippedLinks"], json!([
        {"kind":"label","reason":"missing","count":1}
    ]));
    assert_eq!(count(&db, "SELECT COUNT(*) FROM tree_node_labels WHERE label_id='l2'")?, 1);
    assert_eq!(count(&db, "SELECT COUNT(*) FROM tree_node_labels")?, 1);
    Ok(())
}

#[test]
fn 場面のピンの書込みエラーでは場面とラベルも確定しない() -> anyhow::Result<()> {
    let db = scene_record("")?;
    scene_sql(&db, "CREATE TRIGGER check_pin BEFORE INSERT ON scene_codex_pins
        WHEN (SELECT COUNT(*) FROM tree_node_labels)=2 BEGIN SELECT RAISE(ABORT,'pin error'); END;")?;
    let err = restore(&db, restore_request("item")).expect_err("pin error");
    assert!(format!("{err:#}").contains("pin error"));
    for table in ["tree_nodes", "tree_node_labels", "scene_codex_pins", "trash_restored_ids"] {
        assert_eq!(count(&db, &format!("SELECT COUNT(*) FROM {table}"))?, 0, "{table}");
    }
    for table in ["trash_items", "trash_link_snapshots"] {
        assert_eq!(count(&db, &format!("SELECT COUNT(*) FROM {table}"))?, 1, "{table}");
    }
    Ok(())
}

#[test]
fn 場面の件数だけの旧控えでは未保存の知らせを保つ() -> anyhow::Result<()> {
    let db = scene_record("")?;
    scene_sql(
        &db,
        "UPDATE trash_link_snapshots SET rows_json=json_remove(rows_json,'$.rows.label','$.rows.scenePin')",
    )?;
    let result = restore(&db, restore_request("item"))?;
    assert_eq!(serde_json::to_value(result)?["skippedLinks"], json!([
        {"kind":"label","reason":"notSaved","count":2},
        {"kind":"scenePin","reason":"notSaved","count":2}
    ]));
    Ok(())
}

#[test]
fn 場面の元の番号への取り消しではラベルとピンの控えを使わない() -> anyhow::Result<()> {
    let db = scene_record("")?;
    scene_sql(
        &db,
        "INSERT INTO tree_nodes(id,project_id,node_type) VALUES ('s','default-project','scene');",
    )?;
    db.with_conn(|conn| {
        let (journal, receipt): (String, String) = conn.query_row(
            "SELECT journal_id,receipt_id FROM trash_link_snapshots", [], |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        let result = super::super::links::undo(conn, PROJECT, "scene", "s", &journal, Some(&receipt))?;
        assert!(result.skipped.is_empty());
        Ok(())
    })?;
    assert_eq!(count(&db, "SELECT COUNT(*) FROM tree_node_labels")?, 0);
    assert_eq!(count(&db, "SELECT COUNT(*) FROM scene_codex_pins")?, 0);
    Ok(())
}

#[test]
fn 場面の控えのうち別の場面の行は使わない() -> anyhow::Result<()> {
    let db = scene_record("")?;
    scene_sql(&db, "UPDATE trash_link_snapshots SET rows_json=json_set(rows_json,
        '$.rows.label[0].node_id','another','$.rows.scenePin[0].scene_id','another')")?;
    let result = restore(&db, restore_request("item"))?;
    assert_eq!(serde_json::to_value(result)?["skippedLinks"], json!([
        {"kind":"label","reason":"unreadable","count":1},
        {"kind":"scenePin","reason":"unreadable","count":1}
    ]));
    assert_eq!(count(&db, "SELECT COUNT(*) FROM tree_node_labels")?, 1);
    assert_eq!(count(&db, "SELECT COUNT(*) FROM scene_codex_pins")?, 1);
    Ok(())
}

#[test]
fn 場面のピンは先に復元した項目の番号に結ぶ() -> anyhow::Result<()> {
    let db = scene_record("")?;
    scene_sql(&db, "DELETE FROM codex_entries WHERE id='a'")?;
    create(&db, structure_payload("entry", "codex-entry", json!({
        "originalId":"a", "name":"項目", "category":"lore", "contextMode":"hidden"
    })))?;
    let entry = restore(&db, restore_request("entry"))?;
    let scene = restore(&db, restore_request("item"))?;
    assert!(scene.skipped_links.is_empty());
    let rows = db.execute(
        "SELECT * FROM scene_codex_pins WHERE scene_id=?1 AND entry_id=?2",
        &[json!(scene.new_id), json!(entry.new_id)],
        "all",
    )?;
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["created_at"], "p1");
    Ok(())
}

fn deleted_pin_pair() -> anyhow::Result<Database> {
    let db = test_db();
    scene_sql(
        &db,
        "INSERT INTO tree_nodes(id,project_id,node_type) VALUES ('s','default-project','scene');
        INSERT INTO codex_entries(id,project_id,type) VALUES ('a','default-project','lore');
        INSERT INTO scene_codex_pins VALUES ('s','a','p1');",
    )?;
    let receipt =
        db.with_conn(|conn| super::super::links::capture(conn, PROJECT, "codex-entry", "a", "j"))?;
    scene_sql(&db, "DELETE FROM codex_entries WHERE id='a'")?;
    record(&db, "entry", "codex-entry", "a", &receipt)?;
    let deleted = delete_scene(&db, "s")?;
    record(&db, "item", "scene", "s", &deleted["sceneLinkSnapshots"][0])?;
    Ok(db)
}

#[test]
fn 項目のピンは項目と場面の順に復元しても両端を結ぶ() -> anyhow::Result<()> {
    let db = deleted_pin_pair()?;
    let entry = restore(&db, restore_request("entry"))?;
    let scene = restore(&db, restore_request("item"))?;
    let rows = db.execute(
        "SELECT * FROM scene_codex_pins WHERE scene_id=?1 AND entry_id=?2",
        &[json!(scene.new_id), json!(entry.new_id)],
        "all",
    )?;
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["created_at"], "p1");
    assert_eq!(
        serde_json::to_value(entry)?["skippedLinks"],
        json!([
            {"kind":"scenePin","reason":"pending","count":1}
        ])
    );
    assert!(scene.skipped_links.is_empty());
    assert_eq!(count(&db, "SELECT count(*) FROM trash_pending_links")?, 0);
    Ok(())
}

#[test]
fn 項目のピンは場面と項目の順に復元しても両端を結ぶ() -> anyhow::Result<()> {
    let db = deleted_pin_pair()?;
    let scene = restore(&db, restore_request("item"))?;
    let entry = restore(&db, restore_request("entry"))?;
    assert!(entry.skipped_links.is_empty());
    assert_eq!(
        db.execute(
            "SELECT * FROM scene_codex_pins WHERE scene_id=?1 AND entry_id=?2",
            &[json!(scene.new_id), json!(entry.new_id)],
            "all"
        )?
        .len(),
        1
    );
    Ok(())
}

#[test]
fn 場面の伏線とプロットと出来事と参照を全列で復元する() -> anyhow::Result<()> {
    let db = test_db();
    scene_sql(&db, "INSERT INTO tree_nodes(id,project_id,node_type) VALUES ('s','default-project','scene');
        INSERT INTO codex_entries(id,project_id,type) VALUES ('c','default-project','lore');
        INSERT INTO codex_entry_phases(id,entry_id,label,anchor_node_id,context_mode_override)
            VALUES ('h','c','H','s','hidden');
        INSERT INTO snippets(id,project_id,title,content,scene_id) VALUES ('n','default-project','N','{}','s');
        INSERT INTO events(id,project_id,reveal_scene_id) VALUES ('e','default-project','s');
        INSERT INTO scene_events(scene_id,event_id,incarnation_token) VALUES ('s','e','token');
        INSERT INTO foreshadows(id,project_id,title,payoff_scene_id,created_at,updated_at)
            VALUES ('f','default-project','F','s',0,0);
        INSERT INTO foreshadow_setups(id,foreshadow_id,scene_id,from_pos,to_pos,kind,strength,ai_reasoning,semantic_key,created_at,updated_at)
            VALUES ('u','f','s',1,3,'designated_existing','strong','理由','f|s|1|3',4,5);
        INSERT INTO foreshadow_payoffs(id,foreshadow_id,scene_id,is_primary,semantic_key,created_at,updated_at)
            VALUES ('p','f','s',1,'f|s||',6,7);
        INSERT INTO foreshadow_setup_payoff_links VALUES ('f','u','p','unspecified','理由',8);
        INSERT INTO plot_threads(id,project_id,start_node_id) VALUES ('t','default-project','s'),('v','default-project',NULL);
        INSERT INTO plot_thread_scene_links(id,thread_id,node_id,phase_type,note,sort_order,semantic_key,version)
            VALUES ('l','t','s','turn','注','aa','t|s|turn',2);
        INSERT INTO plot_thread_branches(id,project_id,from_thread_id,to_thread_id,at_node_id,kind,semantic_key)
            VALUES ('b','default-project','t','v','s','branch','t|v|s|branch');")?;
    let deleted = delete_scene(&db, "s")?;
    record(&db, "item", "scene", "s", &deleted["sceneLinkSnapshots"][0])?;
    let rows = db.with_conn(|conn| {
        let raw: String =
            conn.query_row("SELECT rows_json FROM trash_link_snapshots", [], |r| {
                r.get(0)
            })?;
        Ok(serde_json::from_str::<Value>(&raw)?["rows"].clone())
    })?;
    let restored = restore(&db, restore_request("item"))?;
    assert!(
        restored.skipped_links.is_empty(),
        "{:?}",
        restored.skipped_links
    );
    assert_eq!(
        restore(&db, restore_request("item"))?.new_id,
        restored.new_id
    );
    for (name, table, column) in [
        ("setups", "foreshadow_setups", "scene_id"),
        ("payoffs", "foreshadow_payoffs", "scene_id"),
        ("payoffSupport", "foreshadow_setup_payoff_links", ""),
        ("plot", "plot_thread_scene_links", "node_id"),
        ("plotBranch", "plot_thread_branches", "at_node_id"),
        ("sceneEvent", "scene_events", "scene_id"),
    ] {
        let mut expected = rows[name][0].clone();
        db.with_conn(|conn| {
            let mut stmt = conn.prepare(&format!("PRAGMA table_info({table})"))?;
            for key in stmt.query_map([], |r| r.get::<_, String>(1))? {
                let key = key?;
                assert!(expected.get(&key).is_some(), "{table}.{key}");
            }
            Ok(())
        })?;
        if !column.is_empty() {
            expected[column] = json!(restored.new_id);
        }
        if let Some(key) = expected["semantic_key"].as_str() {
            expected["semantic_key"] = json!(key.replace("|s|", &format!("|{}|", restored.new_id)));
        }
        assert_eq!(
            db.execute(&format!("SELECT * FROM {table}"), &[], "all")?,
            [expected.as_object().unwrap().clone()]
        );
    }
    for sql in ["SELECT count(*) FROM snippets WHERE scene_id=?1",
                "SELECT count(*) FROM events WHERE reveal_scene_id=?1",
                "SELECT count(*) FROM plot_threads WHERE start_node_id=?1",
                "SELECT count(*) FROM foreshadows WHERE payoff_scene_id=?1",
                "SELECT count(*) FROM codex_entry_phases WHERE anchor_node_id=?1 AND context_mode_override='hidden'"] {
        assert_eq!(db.execute(sql, &[json!(restored.new_id)], "get")?[0]["count(*)"], 1, "{sql}");
    }
    for (op, version_key, version) in [
        ("phase.update", "baseVersion", 0),
        ("phase.delete", "expectedVersion", 1),
    ] {
        let mut request = json!({"operation":op,"projectId":PROJECT,"requestId":op,"sessionId":"session",
            "eventUid":op,"origin":"human","surface":"manual","phaseId":"h"});
        request[version_key] = json!(version);
        if op == "phase.update" {
            request["label"] = json!("編集");
        }
        crate::codex_writes::agent_codex_mutate_impl(&db, serde_json::from_value(request)?)?;
    }
    let mut event = json!({"projectId":PROJECT,"sessionId":"session","surface":"manual", "eventId":"e",
        "baseVersion":count(&db,"SELECT version FROM events WHERE id='e'")?,"title":"編集"});
    crate::agent_writes::agent_event_update_impl(&db, serde_json::from_value(event.clone())?)?;
    event.as_object_mut().unwrap().remove("title");
    event["baseVersion"] = json!(count(&db, "SELECT version FROM events WHERE id='e'")?);
    crate::agent_writes::agent_event_delete_impl(&db, serde_json::from_value(event)?)?;
    crate::foreshadow::update(
        &db,
        "f".into(),
        serde_json::from_value(json!({"projectId":PROJECT,
        "requestId":"edit-f","sessionId":"session","eventUid":"edit-f","origin":"human","baseVersion":0,"title":"編集"}))?,
    )?;
    crate::foreshadow::delete(
        &db,
        serde_json::from_value(json!({"projectId":PROJECT,"id":"f",
        "requestId":"delete-f","sessionId":"session","eventUid":"delete-f","origin":"human","baseVersion":1}))?,
    )?;
    crate::domain_writes::tree_node_patch(
        &db,
        serde_json::from_value(json!({
            "projectId":PROJECT,"requestId":"edit-s","sessionId":"session","eventUid":"edit-s","origin":"human",
            "nodeId":restored.new_id,"baseVersion":count(&db,"SELECT version FROM tree_nodes WHERE node_type='scene'")?,
            "bumpVersion":true,"updatedAt":"2026-11-22T00:00:00.000Z","patch":{"title":"編集"}
        }))?,
    )?;
    delete_scene(&db, &restored.new_id)?;
    Ok(())
}

#[test]
fn 保留したピンの書込みは相手の復元と一緒に確定する() -> anyhow::Result<()> {
    let db = deleted_pin_pair()?;
    restore(&db, restore_request("entry"))?;
    scene_sql(&db, "CREATE TRIGGER fail BEFORE INSERT ON scene_codex_pins BEGIN SELECT RAISE(ABORT,'test'); END;")?;
    assert!(restore(&db, restore_request("item")).is_err());
    assert_eq!(count(&db, "SELECT count(*) FROM trash_pending_links")?, 1);
    assert_eq!(count(&db, "SELECT count(*) FROM tree_nodes")?, 0);
    assert_eq!(count(&db, "SELECT count(*) FROM trash_items")?, 1);
    scene_sql(
        &db,
        "UPDATE trash_pending_links SET created_at=datetime('now','-3 days');
        UPDATE trash_restored_ids SET created_at=datetime('now','-3 days');",
    )?;
    prune(&db, PROJECT.into(), 1, 50)?;
    assert_eq!(count(&db, "SELECT count(*) FROM trash_pending_links")?, 0);
    assert_eq!(count(&db, "SELECT count(*) FROM trash_restored_ids")?, 0);
    Ok(())
}

#[test]
fn 復元する相手の作品と種類と空欄と同じキーを確かめる() -> anyhow::Result<()> {
    let db = test_db();
    scene_sql(&db, "INSERT INTO projects(id,title) VALUES ('other','別');
        INSERT INTO tree_nodes(id,project_id,node_type) VALUES ('s','default-project','scene'), ('live','default-project','scene');
        INSERT INTO events(id,project_id) VALUES ('a','default-project'),('b','default-project'),('c','default-project');
        INSERT INTO scene_events(scene_id,event_id,incarnation_token) VALUES ('s','a','old'),('s','b','old'),('s','c','old');
        INSERT INTO snippets(id,project_id,scene_id) VALUES ('n','default-project','s');")?;
    let receipt = delete_scene(&db, "s")?;
    record(&db, "item", "scene", "s", &receipt["sceneLinkSnapshots"][0])?;
    scene_sql(&db, "UPDATE events SET project_id='other' WHERE id='b'; DELETE FROM events WHERE id='c';
        UPDATE snippets SET scene_id='live' WHERE id='n';
        CREATE TRIGGER keep AFTER INSERT ON tree_nodes BEGIN INSERT INTO scene_events(scene_id,event_id,incarnation_token) VALUES (NEW.id,'a','now'); END;")?;
    let result = restore(&db, restore_request("item"))?;
    assert_eq!(
        count(
            &db,
            "SELECT count(*) FROM scene_events WHERE incarnation_token='now'"
        )?,
        1
    );
    assert_eq!(count(&db, "SELECT count(*) FROM scene_events")?, 1);
    assert_eq!(
        count(&db, "SELECT count(*) FROM snippets WHERE scene_id='live'")?,
        1
    );
    assert_eq!(
        serde_json::to_value(result)?["skippedLinks"],
        json!([
            {"kind":"sceneEvent","reason":"occupied","count":1},
            {"kind":"sceneEvent","reason":"mismatch","count":1},
            {"kind":"sceneEvent","reason":"missing","count":1},
            {"kind":"snippetScene","reason":"occupied","count":1}
        ])
    );
    Ok(())
}

#[test]
fn 項目と場面の保留はピンと視点を一緒に結ぶ() -> anyhow::Result<()> {
    let db = test_db();
    scene_sql(&db, "INSERT INTO codex_entries(id,project_id,type) VALUES ('a','default-project','lore');
        INSERT INTO tree_nodes(id,project_id,node_type,pov_character_id,location_id) VALUES ('s','default-project','scene','a','a');
        INSERT INTO scene_codex_pins VALUES ('s','a','p1');")?;
    let receipt =
        db.with_conn(|conn| super::super::links::capture(conn, PROJECT, "codex-entry", "a", "j"))?;
    scene_sql(&db, "DELETE FROM codex_entries WHERE id='a'")?;
    record(&db, "entry", "codex-entry", "a", &receipt)?;
    let deleted = delete_scene(&db, "s")?;
    record(&db, "item", "scene", "s", &deleted["sceneLinkSnapshots"][0])?;
    let entry = restore(&db, restore_request("entry"))?;
    assert_eq!(entry.skipped_links.len(), 3);
    assert!(entry
        .skipped_links
        .iter()
        .all(|row| row.reason == "pending"));
    assert_eq!(count(&db, "SELECT count(*) FROM trash_pending_links")?, 3);
    let scene = restore(&db, restore_request("item"))?;
    assert!(scene.skipped_links.is_empty());
    assert_eq!(
        db.execute(
            "SELECT * FROM tree_nodes WHERE id=?1 AND pov_character_id=?2 AND location_id=?2",
            &[json!(scene.new_id), json!(entry.new_id)],
            "all"
        )?
        .len(),
        1
    );
    assert_eq!(count(&db, "SELECT count(*) FROM trash_pending_links")?, 0);
    delete_scene(&db, &scene.new_id)?;
    Ok(())
}

#[test]
fn 保留の上限と期限は相手の控えに件数だけ残す() -> anyhow::Result<()> {
    for (age, reason) in [("-2 days", "expired"), ("now", "limit")] {
        let db = deleted_pin_pair()?;
        restore(&db, restore_request("entry"))?;
        scene_sql(&db, "UPDATE trash_items SET deleted_at=datetime('now')")?;
        if age == "now" {
            scene_sql(&db,"INSERT INTO trash_pending_links SELECT project_id,kind,original_id,rows_json,created_at FROM trash_pending_links")?;
        } else {
            scene_sql(
                &db,
                "UPDATE trash_pending_links SET created_at=datetime('now','-2 days')",
            )?;
        }
        prune(&db, PROJECT.into(), 1, 1)?;
        let scene = restore(&db, restore_request("item"))?;
        assert_eq!(
            serde_json::to_value(scene)?["skippedLinks"],
            json!([
                {"kind":"scenePin","reason":reason,"count":1}
            ])
        );
        assert_eq!(count(&db, "SELECT count(*) FROM trash_pending_links")?, 0);
    }
    Ok(())
}

#[test]
fn フェーズのアンカーを両順で結び隠す指定を保つ() -> anyhow::Result<()> {
    for first in ["item", "entry"] {
        let db = test_db();
        scene_sql(&db,"INSERT INTO tree_nodes(id,project_id,node_type) VALUES ('s','default-project','scene');
            INSERT INTO codex_entries(id,project_id,type) VALUES ('a','default-project','lore');
            INSERT INTO codex_entry_phases(id,entry_id,label,anchor_node_id,context_mode_override) VALUES ('h','a','H','s','hidden');")?;
        let deleted = delete_scene(&db, "s")?;
        record(&db, "item", "scene", "s", &deleted["sceneLinkSnapshots"][0])?;
        scene_sql(&db, "DELETE FROM codex_entries WHERE id='a'")?;
        create(
            &db,
            structure_payload(
                "entry",
                "codex-entry",
                json!({
                    "originalId":"a","category":"lore","name":"名","contextMode":"mentioned",
                    "phases":[{"id":"h","label":"H","contextModeOverride":"unknown"}]
                }),
            ),
        )?;
        restore(&db, restore_request(first))?;
        restore(
            &db,
            restore_request(if first == "item" { "entry" } else { "item" }),
        )?;
        assert_eq!(count(&db,"SELECT count(*) FROM codex_entry_phases p JOIN codex_entries c ON c.id=p.entry_id
            WHERE c.context_mode='hidden' AND p.context_mode_override='hidden' AND p.anchor_node_id='restored-scene:item'")?,1);
        assert_eq!(count(&db, "SELECT count(*) FROM trash_pending_links")?, 0);
        delete_scene(&db, "restored-scene:item")?;
    }
    Ok(())
}

#[test]
fn 項目同士の関係は相手の復元まで向きと名前を保留する() -> anyhow::Result<()> {
    let db = test_db();
    scene_sql(
        &db,
        "INSERT INTO codex_entries(id,project_id,type,parent_id) VALUES
        ('a','default-project','lore',NULL),('b','default-project','lore','a');
        INSERT INTO codex_relations(id,project_id,from_codex_id,to_codex_id,label,semantic_key)
            VALUES ('r','default-project','b','a','関係','key');
        INSERT INTO codex_dismissed_relations VALUES ('a','b');",
    )?;
    for id in ["a", "b"] {
        let receipt = db
            .with_conn(|conn| super::super::links::capture(conn, PROJECT, "codex-entry", id, id))?;
        scene_sql(&db, &format!("DELETE FROM codex_entries WHERE id='{id}'"))?;
        record(&db, id, "codex-entry", id, &receipt)?;
    }
    let a = restore(&db, restore_request("a"))?;
    assert_eq!(a.skipped_links.len(), 3);
    assert!(a.skipped_links.iter().all(|s| s.reason == "pending"));
    let b = restore(&db, restore_request("b"))?;
    assert!(b.skipped_links.is_empty());
    for sql in [
        "SELECT * FROM codex_relations WHERE from_codex_id=?2 AND to_codex_id=?1 AND label='関係'",
        "SELECT * FROM codex_entries WHERE parent_id=?1 AND id=?2",
        "SELECT * FROM codex_dismissed_relations WHERE entry_id=?1 AND dismissed_id=?2",
    ] {
        assert_eq!(
            db.execute(sql, &[json!(a.new_id), json!(b.new_id)], "all")?
                .len(),
            1
        );
    }
    assert_eq!(count(&db, "SELECT count(*) FROM trash_pending_links")?, 0);
    Ok(())
}

#[test]
fn 場面以外の番号にピンを結ばず保留もしない() -> anyhow::Result<()> {
    let db = deleted_pin_pair()?;
    scene_sql(
        &db,
        "INSERT INTO tree_nodes(id,project_id,node_type) VALUES ('s','default-project','folder')",
    )?;
    let entry = restore(&db, restore_request("entry"))?;
    assert_eq!(
        serde_json::to_value(entry)?["skippedLinks"],
        json!([
            {"kind":"scenePin","reason":"mismatch","count":1}
        ])
    );
    assert_eq!(count(&db, "SELECT count(*) FROM trash_pending_links")?, 0);
    assert_eq!(count(&db, "SELECT count(*) FROM scene_codex_pins")?, 0);
    Ok(())
}

fn deleted_support_pair() -> anyhow::Result<Database> {
    let db = test_db();
    scene_sql(&db, "INSERT INTO tree_nodes(id,project_id,node_type) VALUES
        ('s','default-project','scene'),('t','default-project','scene');
        INSERT INTO foreshadows(id,project_id,title,created_at,updated_at) VALUES ('f','default-project','F',0,0);
        INSERT INTO foreshadow_setups(id,foreshadow_id,scene_id,from_pos,to_pos,kind,semantic_key,created_at,updated_at)
            VALUES ('u','f','s',1,3,'designated_existing','f|s|1|3',4,5);
        INSERT INTO foreshadow_payoffs(id,foreshadow_id,scene_id,semantic_key,created_at,updated_at)
            VALUES ('p','f','t','f|t||',6,7);
        INSERT INTO foreshadow_setup_payoff_links VALUES ('f','u','p','unspecified','説明',8);")?;
    for id in ["s", "t"] {
        let receipt = delete_scene(&db, id)?;
        record(&db, id, "scene", id, &receipt["sceneLinkSnapshots"][0])?;
    }
    Ok(db)
}

#[test]
fn 仕込みと回収が別の場面にある時は両方の復元で組を結ぶ() -> anyhow::Result<()> {
    let db = deleted_support_pair()?;
    let first = restore(&db, restore_request("s"))?;
    assert_eq!(
        serde_json::to_value(first)?["skippedLinks"],
        json!([
            {"kind":"payoffSupport","reason":"pending","count":1}
        ])
    );
    let second = restore(&db, restore_request("t"))?;
    assert!(second.skipped_links.is_empty());
    assert_eq!(
        count(
            &db,
            "SELECT count(*) FROM foreshadow_setup_payoff_links WHERE foreshadow_id='f'
        AND setup_id='u' AND payoff_id='p' AND explanation='説明'"
        )?,
        1
    );
    assert_eq!(count(&db, "SELECT count(*) FROM trash_pending_links")?, 0);
    delete_scene(&db, &second.new_id)?;
    Ok(())
}

#[test]
fn 保留中に項目を再び削除しても新しい写しにピンを結ぶ() -> anyhow::Result<()> {
    for scene_first in [false, true] {
        let db = deleted_pin_pair()?;
        let a = restore(&db, restore_request("entry"))?;
        let receipt = db.with_conn(|conn| {
            super::super::links::capture(conn, PROJECT, "codex-entry", &a.new_id, "j2")
        })?;
        scene_sql(&db, "DELETE FROM codex_entries")?;
        record(&db, "again", "codex-entry", &a.new_id, &receipt)?;
        if scene_first {
            restore(&db, restore_request("item"))?;
        }
        let b = restore(&db, restore_request("again"))?;
        if !scene_first {
            restore(&db, restore_request("item"))?;
        }
        assert_eq!(db.execute("SELECT * FROM scene_codex_pins WHERE entry_id=?1 AND scene_id='restored-scene:item'",
            &[json!(b.new_id)], "all")?.len(),1);
        assert_eq!(count(&db, "SELECT count(*) FROM trash_pending_links")?, 0);
    }
    Ok(())
}

#[test]
fn 控えを持たない伏線でも保留の期限を件数で知らせる() -> anyhow::Result<()> {
    let db = test_db();
    scene_sql(&db,"INSERT INTO tree_nodes(id,project_id,node_type) VALUES ('s','default-project','scene');
        INSERT INTO foreshadows(id,project_id,title,payoff_scene_id,created_at,updated_at) VALUES ('f','default-project','F','s',0,0);")?;
    let receipt = delete_scene(&db, "s")?;
    record(&db, "item", "scene", "s", &receipt["sceneLinkSnapshots"][0])?;
    scene_sql(&db, "DELETE FROM foreshadows")?;
    create(
        &db,
        structure_payload("f", "foreshadow", json!({"originalId":"f","title":"F"})),
    )?;
    restore(&db, restore_request("item"))?;
    scene_sql(
        &db,
        "UPDATE trash_items SET deleted_at=datetime('now');
        UPDATE trash_pending_links SET created_at=datetime('now','-2 days')",
    )?;
    prune(&db, PROJECT.into(), 1, 50)?;
    let result = restore(&db, restore_request("f"))?;
    assert_eq!(
        serde_json::to_value(result)?["skippedLinks"],
        json!([
            {"kind":"payoffScene","reason":"expired","count":1}
        ])
    );
    Ok(())
}

fn trash_foreshadow(db: &Database) -> anyhow::Result<()> {
    scene_sql(db, "DELETE FROM foreshadows WHERE id='f'")?;
    create(
        db,
        structure_payload("f", "foreshadow", json!({"originalId":"f","title":"F"})),
    )?;
    Ok(())
}

fn assert_support_pair(db: &Database) -> anyhow::Result<()> {
    assert_eq!(
        count(db, "SELECT count(*) FROM foreshadow_setup_payoff_links l
            JOIN foreshadow_setups s ON s.foreshadow_id=l.foreshadow_id AND s.id=l.setup_id
            JOIN foreshadow_payoffs p ON p.foreshadow_id=l.foreshadow_id AND p.id=l.payoff_id
            WHERE l.foreshadow_id='restored-foreshadow:f' AND l.setup_id='u' AND l.payoff_id='p'
              AND s.scene_id='restored-scene:s' AND p.scene_id='restored-scene:t'")?,
        1
    );
    assert_eq!(count(db, "SELECT count(*) FROM trash_pending_links")?, 0);
    Ok(())
}

#[test]
fn 保留の再開で伏線を最後に復元しても仕込みと回収の組を結ぶ() -> anyhow::Result<()> {
    let db = deleted_support_pair()?;
    trash_foreshadow(&db)?;
    for item in ["s", "t", "f"] {
        restore(&db, restore_request(item))?;
    }
    assert_support_pair(&db)
}

#[test]
fn 保留の再開で先に復元した伏線の組は元の番号の控えから回収を待つ() -> anyhow::Result<()> {
    let db = deleted_support_pair()?;
    trash_foreshadow(&db)?;
    restore(&db, restore_request("f"))?;
    let scene = restore(&db, restore_request("s"))?;
    assert_eq!(
        serde_json::to_value(scene)?["skippedLinks"],
        json!([{"kind":"payoffSupport","reason":"pending","count":1}])
    );
    restore(&db, restore_request("t"))?;
    assert_support_pair(&db)
}

fn trash_scene_again(db: &Database, id: &str) -> anyhow::Result<()> {
    let deleted = delete_scene(db, id)?;
    record(db, "again", "scene", id, &deleted["sceneLinkSnapshots"][0])
}

#[test]
fn 保留の再開で仕込みの場面を再削除しても元の伏線の組を結ぶ() -> anyhow::Result<()> {
    let db = deleted_support_pair()?;
    trash_foreshadow(&db)?;
    let scene = restore(&db, restore_request("s"))?;
    trash_scene_again(&db, &scene.new_id)?;
    restore(&db, restore_request("f"))?;
    restore(&db, restore_request("again"))?;
    restore(&db, restore_request("t"))?;
    assert_eq!(count(&db, "SELECT count(*) FROM foreshadow_setup_payoff_links
        WHERE foreshadow_id='restored-foreshadow:f' AND setup_id='u' AND payoff_id='p'")?, 1);
    Ok(())
}

#[test]
fn 保留の再開で伏線を再削除しても元の控えから回収を待つ() -> anyhow::Result<()> {
    let db = deleted_support_pair()?;
    trash_foreshadow(&db)?;
    let f = restore(&db, restore_request("f"))?;
    scene_sql(&db, "DELETE FROM foreshadows")?;
    create(&db, structure_payload("again", "foreshadow", json!({
        "originalId":f.new_id, "title":"F"
    })))?;
    for item in ["s", "again", "t"] {
        restore(&db, restore_request(item))?;
    }
    assert_eq!(count(&db, "SELECT count(*) FROM foreshadow_setup_payoff_links
        WHERE foreshadow_id='restored-foreshadow:again' AND setup_id='u' AND payoff_id='p'")?, 1);
    Ok(())
}

#[test]
fn 保留の再開で再削除された場面の番号を待ってピンを結ぶ() -> anyhow::Result<()> {
    let db = deleted_pin_pair()?;
    let scene = restore(&db, restore_request("item"))?;
    trash_scene_again(&db, &scene.new_id)?;
    let entry = restore(&db, restore_request("entry"))?;
    assert_eq!(
        count(&db, "SELECT count(*) FROM trash_pending_links
            WHERE kind='scene' AND original_id='restored-scene:item'")?,
        1
    );
    let again = restore(&db, restore_request("again"))?;
    assert_eq!(
        db.execute(
            "SELECT * FROM scene_codex_pins WHERE scene_id=?1 AND entry_id=?2",
            &[json!(again.new_id), json!(entry.new_id)],
            "all"
        )?.len(),
        1
    );
    assert_eq!(count(&db, "SELECT count(*) FROM trash_pending_links")?, 0);
    Ok(())
}

#[test]
fn 保留の再開で二度復元した項目とフェーズをたどってアンカーを結ぶ() -> anyhow::Result<()> {
    let db = test_db();
    scene_sql(&db, "INSERT INTO tree_nodes(id,project_id,node_type) VALUES ('s','default-project','scene');
        INSERT INTO codex_entries(id,project_id,type) VALUES ('a','default-project','lore');
        INSERT INTO codex_entry_phases(id,entry_id,label,anchor_node_id) VALUES ('h','a','H','s');")?;
    let deleted = delete_scene(&db, "s")?;
    record(&db, "s", "scene", "s", &deleted["sceneLinkSnapshots"][0])?;
    for (item, entry, phase) in [
        ("entry", "a", "h"),
        ("again", "restored-codex-entry:entry", "restored-phase:entry:0"),
    ] {
        scene_sql(&db, "DELETE FROM codex_entries")?;
        create(&db, structure_payload(item, "codex-entry", json!({
            "originalId":entry,"category":"lore","name":"名","contextMode":"hidden",
            "phases":[{"id":phase,"label":"H","contextModeOverride":"hidden"}]
        })))?;
        restore(&db, restore_request(item))?;
    }
    restore(&db, restore_request("s"))?;
    assert_eq!(count(&db, "SELECT count(*) FROM codex_entry_phases
        WHERE id='restored-phase:again:0' AND anchor_node_id='restored-scene:s'")?, 1);
    Ok(())
}

fn assert_foreshadow_update(db: &Database, paths: Value) -> anyhow::Result<()> {
    let events = db.execute(
        "SELECT e.changed_paths_json FROM narrative_change_events e
         JOIN narrative_change_transactions t ON t.id=e.transaction_id
         WHERE t.source_domain='trash.restore' AND t.request_id='restore-request:again'
           AND e.object_key_json->>'kind'='foreshadow'
           AND e.object_key_json->>'foreshadowId'='restored-foreshadow:f'
           AND e.mutation_kind='update' AND e.before_version=0 AND e.after_version=0
           AND e.before_digest<>e.after_digest",
        &[],
        "all",
    )?;
    assert_eq!(events.len(), 1);
    let actual: Value = serde_json::from_str(events[0]["changed_paths_json"].as_str().unwrap())?;
    assert_eq!(actual, paths);
    Ok(())
}

#[test]
fn 保留の再開で再削除した場面の仕込みと回収先を伏線の台帳に記す() -> anyhow::Result<()> {
    let db = test_db();
    scene_sql(&db, "INSERT INTO tree_nodes(id,project_id,node_type) VALUES ('s','default-project','scene');
        INSERT INTO foreshadows(id,project_id,title,payoff_scene_id,created_at,updated_at)
            VALUES ('f','default-project','F','s',0,0);
        INSERT INTO foreshadow_setups(id,foreshadow_id,scene_id,from_pos,to_pos,kind,semantic_key,created_at,updated_at)
            VALUES ('u','f','s',1,3,'designated_existing','f|s|1|3',4,5);")?;
    let deleted = delete_scene(&db, "s")?;
    record(&db, "s", "scene", "s", &deleted["sceneLinkSnapshots"][0])?;
    trash_foreshadow(&db)?;
    let scene = restore(&db, restore_request("s"))?;
    trash_scene_again(&db, &scene.new_id)?;
    restore(&db, restore_request("f"))?;
    restore(&db, restore_request("again"))?;
    assert_eq!(count(&db, "SELECT count(*) FROM foreshadow_setups
        WHERE scene_id='restored-scene:again' AND foreshadow_id='restored-foreshadow:f'")?, 1);
    assert_foreshadow_update(&db, json!(["/payoffSceneId", "/setups"]))
}

#[test]
fn 保留の再開で再削除した項目の紐づけを伏線の台帳に記す() -> anyhow::Result<()> {
    let db = test_db();
    scene_sql(&db, "INSERT INTO codex_entries(id,project_id,type) VALUES ('a','default-project','lore');
        INSERT INTO foreshadows(id,project_id,title,created_at,updated_at) VALUES ('f','default-project','F',0,0);
        INSERT INTO foreshadow_codex_links(foreshadow_id,codex_entry_id) VALUES ('f','a');")?;
    let mut id = "a".to_string();
    for item in ["entry", "again"] {
        let receipt = db.with_conn(|conn| {
            super::super::links::capture(conn, PROJECT, "codex-entry", &id, item)
        })?;
        scene_sql(&db, "DELETE FROM codex_entries")?;
        record(&db, item, "codex-entry", &id, &receipt)?;
        if item == "entry" {
            trash_foreshadow(&db)?;
        } else {
            restore(&db, restore_request("f"))?;
        }
        id = restore(&db, restore_request(item))?.new_id;
    }
    assert_foreshadow_update(&db, json!(["/codexEntryIds"]))
}

#[test]
fn 保留の再開前に掃除した壊れた行は種類不明として数える() -> anyhow::Result<()> {
    let db = deleted_pin_pair()?;
    restore(&db, restore_request("entry"))?;
    scene_sql(&db, "UPDATE trash_items SET deleted_at=datetime('now');
        UPDATE trash_pending_links SET rows_json='{', created_at=datetime('now','-2 days')")?;
    prune(&db, PROJECT.into(), 1, 50)?;
    let scene = restore(&db, restore_request("item"))?;
    assert_eq!(
        serde_json::to_value(scene)?["skippedLinks"],
        json!([{"kind":"unknown","reason":"expired","count":1}])
    );
    Ok(())
}

#[test]
fn relation_category_is_preserved_for_pending_links_and_waiting_owners() -> anyhow::Result<()> {
    for repeat in [false, true] {
        let db = test_db();
        scene_sql(
            &db,
            "INSERT INTO codex_entries(id,project_id,type) VALUES
            ('a','default-project','lore'),('b','default-project','lore');
            INSERT INTO codex_relations(id,project_id,from_codex_id,to_codex_id,label,semantic_key)
                VALUES ('r','default-project','b','a','関係','key');",
        )?;
        crate::codex_writes::tests::set_category(&db, PROJECT, "r", "human", Some("友人"))?;
        let delete = |item: &str, id: &str| -> anyhow::Result<()> {
            let receipt = db.with_conn(|conn| {
                super::super::links::capture(conn, PROJECT, "codex-entry", id, item)
            })?;
            db.execute("DELETE FROM codex_entries WHERE id=?1", &[json!(id)], "run")?;
            record(&db, item, "codex-entry", id, &receipt)?;
            Ok(())
        };
        delete("a", "a")?;
        delete("b", "b")?;
        let mut a = restore(&db, restore_request("a"))?;
        assert_eq!(count(&db, "SELECT COUNT(*) FROM trash_pending_links")?, 1);
        if repeat {
            delete("again", &a.new_id)?;
        }
        let b = restore(&db, restore_request("b"))?;
        if repeat {
            assert_eq!(count(&db, "SELECT COUNT(*) FROM codex_relations")?, 0);
            a = restore(&db, restore_request("again"))?;
        }
        let rows=db.execute("SELECT category,category_source FROM codex_relations WHERE from_codex_id=?1 AND to_codex_id=?2",
            &[json!(b.new_id),json!(a.new_id)],"all")?;
        assert_eq!(
            json!(rows),
            json!([{"category":"友人","category_source":"human"}])
        );
        assert_eq!(count(&db, "SELECT COUNT(*) FROM trash_pending_links")?, 0);
    }
    Ok(())
}
