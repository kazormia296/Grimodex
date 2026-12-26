//! 紐づけの復元が、普通の編集と同じ版の照合を通り、変更の記録を対象ごとに 1 件残すことを確かめる。

use super::*;

fn one<T: rusqlite::types::FromSql>(db: &Database, sql: &str) -> anyhow::Result<T> {
    db.with_conn(|conn| Ok(conn.query_row(sql, [], |row| row.get(0))?))
}

fn run(db: &Database, sql: &str) -> anyhow::Result<()> {
    db.with_conn(|conn| Ok(conn.execute_batch(sql)?))
}

fn capture(db: &Database, kind: &str, original: &str) -> anyhow::Result<Value> {
    db.with_conn(|conn| super::super::links::capture(conn, PROJECT, kind, original, "j"))
}

fn record_codex(db: &Database, receipt: &Value) -> anyhow::Result<()> {
    let payload = structure_payload(
        "item",
        "codex-entry",
        json!({
            "originalId":"x", "title":"メモ", "category":"lore", "name":"項目",
            "contextMode":"hidden", "body":"{}", "tags":"[]"
        }),
    );
    let mut request = serde_json::to_value(payload)?;
    request["linkReceiptId"] = receipt["receiptId"].clone();
    create(db, serde_json::from_value(request)?)?;
    Ok(())
}

/// 指定の取引の記録を、対象の鍵の順に返す。
fn feed(db: &Database, source_domain: &str) -> anyhow::Result<Vec<(Value, i64, i64)>> {
    db.with_conn(|conn| {
        let mut stmt = conn.prepare(
            "SELECT e.object_key_json, ifnull(e.before_version,-1), ifnull(e.after_version,-1)
               FROM narrative_change_events e
               JOIN narrative_change_transactions t ON t.id = e.transaction_id
              WHERE t.source_domain = ?1
              ORDER BY e.object_key_json",
        )?;
        let rows = stmt.query_map([source_domain], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, i64>(1)?,
                row.get::<_, i64>(2)?,
            ))
        })?;
        rows.map(|row| {
            let (key, before, after) = row?;
            Ok((serde_json::from_str(&key)?, before, after))
        })
        .collect()
    })
}

fn kinds(rows: &[(Value, i64, i64)]) -> Vec<&str> {
    let mut kinds = rows
        .iter()
        .map(|(key, _, _)| key["kind"].as_str().expect("kind"))
        .collect::<Vec<_>>();
    kinds.sort_unstable();
    kinds
}

fn mutate_codex(db: &Database, operation: &str, extra: Value) -> anyhow::Result<Value> {
    let id = uuid::Uuid::new_v4().to_string();
    let mut fields = json!({
        "operation": operation, "projectId": PROJECT, "requestId": id, "eventUid": id,
        "sessionId": "session", "origin": "human", "surface": "manual"
    });
    for (key, value) in extra.as_object().expect("fields") {
        fields[key] = value.clone();
    }
    crate::codex_writes::agent_codex_mutate_impl(db, serde_json::from_value(fields)?)
}

fn set_participants(db: &Database, base: i64, ids: &[&str]) -> anyhow::Result<Option<i64>> {
    let id = uuid::Uuid::new_v4().to_string();
    crate::chronicle::set_event_participants(
        db,
        crate::chronicle::SetParticipantsPayload {
            project_id: PROJECT.into(),
            request_id: id.clone(),
            session_id: "session".into(),
            event_uid: id,
            event_id: "e".into(),
            codex_entry_ids: ids.iter().map(|id| id.to_string()).collect(),
            base_version: base,
            updated_at: "2026-12-25T00:00:00Z".into(),
        },
    )
}

fn link_payload(
    codex_id: &str,
    base_version: i64,
) -> crate::foreshadow::ForeshadowCodexLinkPayload {
    crate::foreshadow::ForeshadowCodexLinkPayload {
        foreshadow_id: "f".into(),
        codex_id: codex_id.into(),
        project_id: PROJECT.into(),
        base_version,
        context: Default::default(),
    }
}

fn delete_entry(db: &Database) -> anyhow::Result<Value> {
    let base: i64 = one(db, "SELECT version FROM codex_entries WHERE id='x'")?;
    crate::agent_writes::agent_codex_delete_impl(
        db,
        serde_json::from_value(json!({
            "projectId": PROJECT, "sessionId": "session", "surface": "manual",
            "entryId": "x", "baseVersion": base
        }))?,
    )
}

const SETUP: &str = "
    INSERT INTO codex_entries(id,project_id,type,name) VALUES
      ('x','default-project','lore','項目'),('y','default-project','lore','相手');
    INSERT INTO events(id,project_id,title,ordinal) VALUES ('e','default-project','出来事','a0');
    INSERT INTO foreshadows(id,project_id,title,created_at,updated_at)
      VALUES ('f','default-project','伏線',0,0);
    INSERT INTO codex_detail_definitions(id,project_id,type_slug,name)
      VALUES('d','default-project','lore','定義');";

#[test]
fn 復元は出来事の版を進め伏線の版は保って記録し後の普通の編集につながる() -> anyhow::Result<()> {
    let db = test_db();
    run(&db, SETUP)?;
    assert_eq!(set_participants(&db, 0, &["x"])?, Some(1));
    crate::foreshadow::link_codex(&db, link_payload("x", 0))?;
    mutate_codex(
        &db,
        "detail.value.upsert",
        json!({"entryId":"x", "definitionId":"d", "value":"内容"}),
    )?;
    mutate_codex(
        &db,
        "relation.create",
        json!({"relationId":"r", "fromCodexId":"x", "toCodexId":"y", "label":"友"}),
    )?;
    let receipt = capture(&db, "codex-entry", "x")?;
    delete_entry(&db)?;
    record_codex(&db, &receipt)?;
    let event: i64 = one(&db, "SELECT version FROM events WHERE id='e'")?;
    let foreshadow: i64 = one(&db, "SELECT version FROM foreshadows WHERE id='f'")?;
    let transactions = "SELECT count(*) FROM narrative_change_transactions";
    let before: i64 = one(&db, transactions)?;

    let result = restore(&db, restore_request("item"))?;
    assert!(
        result.skipped_links.is_empty(),
        "{:?}",
        result.skipped_links
    );
    assert_eq!(one::<i64>(&db, transactions)?, before + 1);
    let rows = feed(&db, "trash.restore")?;
    assert_eq!(
        kinds(&rows),
        [
            "chronicle-event",
            "codex-detail-value",
            "codex-entry",
            "codex-relation",
            "foreshadow"
        ]
    );
    for (key, before_version, after_version) in &rows {
        if key["kind"] == "chronicle-event" {
            assert_eq!((*before_version, *after_version), (event, event + 1));
        }
        if key["kind"] == "foreshadow" {
            assert_eq!((*before_version, *after_version), (foreshadow, foreshadow));
        }
    }
    assert_eq!(
        one::<i64>(&db, "SELECT version FROM events WHERE id='e'")?,
        event + 1
    );
    assert_eq!(
        one::<i64>(&db, "SELECT version FROM foreshadows WHERE id='f'")?,
        foreshadow
    );

    // 復元の前の版では書けず、後の版からの普通の編集は記録の連続性を保って通る。
    let new_id = result.new_id.as_str();
    assert_eq!(set_participants(&db, event, &[])?, None);
    assert_eq!(
        set_participants(&db, event + 1, &[new_id])?,
        Some(event + 2)
    );
    crate::foreshadow::unlink_codex(&db, link_payload(new_id, foreshadow))?;
    mutate_codex(
        &db,
        "detail.value.upsert",
        json!({"entryId":new_id, "definitionId":"d", "value":"後", "baseVersion":1}),
    )?;
    let relation: String = one(&db, "SELECT id FROM codex_relations")?;
    mutate_codex(&db, "relation.delete", json!({"relationId":relation}))?;
    Ok(())
}

#[test]
fn 開示の二つの欄は版を1回だけ進め書かない相手は版も記録も変えない() -> anyhow::Result<()> {
    let db = test_db();
    run(
        &db,
        "INSERT INTO tree_nodes(id,project_id,node_type) VALUES
           ('old-scene','default-project','scene'),('next','default-project','scene');
         INSERT INTO events(id,project_id,title,reveal_scene_id,author_reveal_scene_id) VALUES
           ('both','default-project','両方','old-scene','old-scene'),('taken','default-project','埋まる','old-scene',NULL),
           ('odd','default-project','形が違う','old-scene',NULL);",
    )?;
    let receipt = capture(&db, "scene", "old-scene")?;
    run(
        &db,
        "DELETE FROM tree_nodes WHERE id='old-scene';
         UPDATE events SET reveal_scene_id='next' WHERE id='taken';
         UPDATE events SET start_minute=1.5 WHERE id='odd';",
    )?;
    let mut request = serde_json::to_value(scene_structure_payload("item"))?;
    request["linkReceiptId"] = receipt["receiptId"].clone();
    create(&db, serde_json::from_value(request)?)?;

    let result = restore(&db, restore_request("item"))?;
    assert_eq!(
        serde_json::to_value(&result.skipped_links)?,
        json!([
            {"kind":"reveal","reason":"occupied","count":1},
            {"kind":"reveal","reason":"unreadable","count":1}
        ])
    );
    let rows = feed(&db, "trash.restore")?;
    let events = rows
        .iter()
        .filter(|(key, _, _)| key["kind"] == "chronicle-event")
        .collect::<Vec<_>>();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].0["eventId"], "both");
    assert_eq!((events[0].1, events[0].2), (0, 1));
    assert_eq!(
        one::<i64>(
            &db,
            "SELECT count(*) FROM events WHERE id='both' AND version=1
               AND reveal_scene_id='restored-scene:item'
               AND author_reveal_scene_id='restored-scene:item'"
        )?,
        1
    );
    assert_eq!(
        one::<i64>(
            &db,
            "SELECT count(*) FROM events WHERE id='taken' AND version=0
               AND reveal_scene_id='next'"
        )?,
        1
    );
    assert_eq!(
        one::<i64>(
            &db,
            "SELECT count(*) FROM events WHERE id='odd' AND version=0
               AND reveal_scene_id IS NULL AND start_minute=1.5"
        )?,
        1
    );
    Ok(())
}

#[test]
fn 削除の取り消しの後も前の出来事と伏線の編集を取り消せる() -> anyhow::Result<()> {
    let db = test_db();
    run(&db, SETUP)?;
    run(
        &db,
        "INSERT INTO event_participants VALUES('e','x','参加');
         INSERT INTO foreshadow_codex_links VALUES ('f','x');
         INSERT INTO codex_detail_values(id,entry_id,definition_id,value,version)
           VALUES('v','x','d','内容',2);
         INSERT INTO codex_relations(id,project_id,from_codex_id,to_codex_id,label,semantic_key)
           VALUES ('r','default-project','x','y','友','key');",
    )?;
    let event_edit = crate::agent_writes::agent_event_update_impl(
        &db,
        serde_json::from_value(json!({
            "projectId": PROJECT, "sessionId": "session", "surface": "manual",
            "eventId": "e", "baseVersion": 0, "title": "後の出来事"
        }))?,
    )?;
    let foreshadow_edit = crate::agent_writes::agent_foreshadow_update_impl(
        &db,
        serde_json::from_value(json!({
            "requestId": "foreshadow-edit", "projectId": PROJECT, "sessionId": "session",
            "foreshadowId": "f", "baseVersion": 0, "title": "後の伏線"
        }))?,
    )?;
    let context = |fields: Value| {
        let id = uuid::Uuid::new_v4().to_string();
        let mut value = json!({
            "requestId": id, "eventUid": id, "projectId": PROJECT, "sessionId": "session",
            "surface": "manual"
        });
        for (key, field) in fields.as_object().expect("fields") {
            value[key] = field.clone();
        }
        value
    };
    let authority = |value: &Value| {
        serde_json::from_value::<crate::agent_writes::RendererCanonicalWriteContext>(value.clone())
    };
    let base: i64 = one(&db, "SELECT version FROM codex_entries WHERE id='x'")?;
    let remove = context(json!({
        "origin": "human", "authorityRoute": "human-direct", "caller": "human-ui",
        "controls": ["runtime-policy","actor-context","typed-writer","occ","change-event",
                     "change-feed"],
        "entryId": "x", "baseVersion": base, "collectLinks": true
    }));
    let deleted = crate::agent_writes::renderer_codex_delete_wire_impl(
        &db,
        serde_json::from_value(remove.clone())?,
        authority(&remove)?,
    )?;
    let receipt = &deleted["linkSnapshot"];
    let event: i64 = one(&db, "SELECT version FROM events WHERE id='e'")?;

    let recreate = context(json!({
        "origin": "undo", "authorityRoute": "history-replay", "caller": "history-controller",
        "controls": ["original-transaction","journal-lineage","typed-writer","occ",
                     "change-event","change-feed"],
        "originalTransactionId": deleted["maintenanceTransactionId"],
        "undoJournalId": deleted["undoJournalId"],
        "entryId": "x", "typeSlug": "lore", "name": "項目", "authorshipSpans": [],
        "linkReceiptId": receipt["receiptId"]
    }));
    let restored = crate::agent_writes::renderer_codex_create_wire_impl(
        &db,
        serde_json::from_value(recreate.clone())?,
        authority(&recreate)?,
    )?;
    assert_eq!(restored["skippedLinks"], json!([]));
    assert_eq!(
        one::<i64>(&db, "SELECT version FROM events WHERE id='e'")?,
        event + 1
    );
    for table in [
        "event_participants",
        "foreshadow_codex_links",
        "codex_detail_values",
        "codex_relations",
    ] {
        assert_eq!(
            one::<i64>(&db, &format!("SELECT count(*) FROM {table}"))?,
            1,
            "{table}"
        );
    }
    // 取り消しの取引でも、対象ごとの記録は 1 件ずつ。
    let duplicated: i64 = one(
        &db,
        "SELECT count(*) FROM (
           SELECT 1 FROM narrative_change_events
            GROUP BY transaction_id, object_key_json HAVING count(*) > 1)",
    )?;
    assert_eq!(duplicated, 0);

    let undo = |journal: &Value| {
        crate::agent_writes::agent_undo_journal_wire_impl(
            &db,
            serde_json::from_value(json!({
                "requestId": uuid::Uuid::new_v4().to_string(), "projectId": PROJECT,
                "sessionId": "session", "journalId": journal, "direction": "undo",
                "authorityRoute": "history-replay", "origin": "undo",
                "caller": "undo-redo-command",
                "controls": ["original-transaction","journal-lineage","typed-writer","occ",
                             "change-event","change-feed"]
            }))?,
        )
    };
    undo(&event_edit["undoJournalId"])?;
    assert_eq!(
        one::<String>(&db, "SELECT title FROM events WHERE id='e'")?,
        "出来事"
    );
    undo(&foreshadow_edit["undoJournalId"])?;
    assert_eq!(
        one::<String>(&db, "SELECT title FROM foreshadows WHERE id='f'")?,
        "伏線"
    );
    Ok(())
}

#[test]
fn 伏線の紐づけの復元は伏線の履歴の中身によらず全部戻る() -> anyhow::Result<()> {
    let db = test_db();
    run(&db, SETUP)?;
    run(
        &db,
        "INSERT INTO foreshadow_codex_links VALUES ('f','x');
         INSERT INTO undo_journal(id,project_id,surface,entity_kind,entity_id,op_kind,
           before_json,after_json,base_version,result_version)
         VALUES ('j','default-project','manual','foreshadow','f','update','{','{',0,0);",
    )?;
    let receipt = capture(&db, "codex-entry", "x")?;
    delete_entry(&db)?;
    record_codex(&db, &receipt)?;

    let result = restore(&db, restore_request("item"))?;
    assert!(
        result.skipped_links.is_empty(),
        "{:?}",
        result.skipped_links
    );
    assert_eq!(
        one::<i64>(&db, "SELECT count(*) FROM foreshadow_codex_links")?,
        1
    );
    assert_eq!(
        one::<i64>(&db, "SELECT version FROM foreshadows WHERE id='f'")?,
        0
    );
    Ok(())
}

fn replay(db: &Database, edit: &Value, direction: &str) -> anyhow::Result<()> {
    crate::agent_writes::agent_undo_journal_wire_impl(
        db,
        serde_json::from_value(json!({
            "requestId": uuid::Uuid::new_v4().to_string(), "projectId": PROJECT,
            "sessionId": "session", "journalId": edit["undoJournalId"], "direction": direction,
            "authorityRoute": "history-replay", "origin": direction,
            "caller": "undo-redo-command",
            "controls": ["original-transaction","journal-lineage","typed-writer","occ",
                         "change-event","change-feed"]
        }))?,
    )?;
    Ok(())
}

fn edit_participants(db: &Database, ids: &[&str]) -> anyhow::Result<Value> {
    let base: i64 = one(db, "SELECT version FROM events WHERE id='e'")?;
    crate::agent_writes::agent_event_set_participants_impl(
        db,
        serde_json::from_value(json!({
            "projectId": PROJECT, "sessionId": "session", "surface": "manual",
            "eventId": "e", "baseVersion": base, "codexEntryIds": ids
        }))?,
    )
}

fn edit_title(db: &Database, title: &str) -> anyhow::Result<Value> {
    let base: i64 = one(db, "SELECT version FROM events WHERE id='e'")?;
    crate::agent_writes::agent_event_update_impl(
        db,
        serde_json::from_value(json!({
            "projectId": PROJECT, "sessionId": "session", "surface": "manual",
            "eventId": "e", "baseVersion": base, "title": title
        }))?,
    )
}

fn participants(db: &Database) -> anyhow::Result<String> {
    one(
        db,
        "SELECT ifnull(group_concat(codex_entry_id, ','), '') FROM
           (SELECT codex_entry_id FROM event_participants WHERE event_id='e'
             ORDER BY codex_entry_id)",
    )
}

#[test]
fn 削除と復元の間の編集を取り消してやり直しても戻した参加は残る() -> anyhow::Result<()> {
    let db = test_db();
    run(&db, SETUP)?;
    let joined = edit_participants(&db, &["x"])?;
    let receipt = capture(&db, "codex-entry", "x")?;
    delete_entry(&db)?;
    record_codex(&db, &receipt)?;
    let added = edit_participants(&db, &["y"])?;
    let renamed = edit_title(&db, "間の編集")?;
    let new_id = restore(&db, restore_request("item"))?.new_id;
    let both = format!("{new_id},y");
    assert_eq!(participants(&db)?, both);

    replay(&db, &renamed, "undo")?;
    assert_eq!(participants(&db)?, both);
    replay(&db, &added, "undo")?;
    assert_eq!(participants(&db)?, new_id);
    replay(&db, &added, "redo")?;
    assert_eq!(participants(&db)?, both);
    replay(&db, &added, "undo")?;
    // 削除の前に足した参加の取り消しは、戻した番号の参加を外す。
    replay(&db, &joined, "undo")?;
    assert_eq!(participants(&db)?, "");
    replay(&db, &joined, "redo")?;
    assert_eq!(participants(&db)?, new_id);
    Ok(())
}

fn edit_roles(db: &Database, rows: &[(&str, &str)]) -> anyhow::Result<Value> {
    let base: i64 = one(db, "SELECT version FROM events WHERE id='e'")?;
    let ids = rows.iter().map(|(id, _)| *id).collect::<Vec<_>>();
    let roles = rows.iter().map(|(_, role)| *role).collect::<Vec<_>>();
    crate::agent_writes::agent_event_set_participants_impl(
        db,
        serde_json::from_value(json!({
            "projectId": PROJECT, "sessionId": "session", "surface": "manual",
            "eventId": "e", "baseVersion": base,
            "codexEntryIds": ids, "participantRoles": roles
        }))?,
    )
}

fn roles(db: &Database) -> anyhow::Result<String> {
    one(
        db,
        "SELECT ifnull(group_concat(codex_entry_id || ':' || ifnull(role,''), ','), '') FROM
           (SELECT codex_entry_id, role FROM event_participants WHERE event_id='e'
             ORDER BY codex_entry_id)",
    )
}

#[test]
fn 原本が残る復元は原本の参加の履歴を保って写しの番号を足す() -> anyhow::Result<()> {
    let db = test_db();
    run(&db, SETUP)?;
    let joined = edit_roles(&db, &[("x", "旧")])?;
    let recast = edit_roles(&db, &[("x", "語り手")])?;
    let receipt = capture(&db, "codex-entry", "x")?;
    delete_entry(&db)?;
    record_codex(&db, &receipt)?;
    run(
        &db,
        "INSERT INTO codex_entries(id,project_id,type) VALUES('x','default-project','lore')",
    )?;
    let added = edit_participants(&db, &["x"])?;
    let new_id = restore(&db, restore_request("item"))?.new_id;
    let both = format!("{new_id}:語り手,x:");
    assert_eq!(roles(&db)?, both);

    replay(&db, &added, "undo")?;
    assert_eq!(roles(&db)?, format!("{new_id}:語り手"));
    replay(&db, &added, "redo")?;
    assert_eq!(roles(&db)?, both);
    replay(&db, &added, "undo")?;

    // 削除の前の編集の往復では、写しは原本と同じ役で並ぶ。
    replay(&db, &recast, "undo")?;
    assert_eq!(roles(&db)?, format!("{new_id}:旧,x:旧"));
    replay(&db, &joined, "undo")?;
    assert_eq!(roles(&db)?, "");
    replay(&db, &joined, "redo")?;
    assert_eq!(roles(&db)?, format!("{new_id}:旧,x:旧"));
    replay(&db, &recast, "redo")?;
    assert_eq!(roles(&db)?, format!("{new_id}:語り手,x:語り手"));
    Ok(())
}

#[test]
fn 別の作品を消した後の復元でも削除後の編集の往復で戻した参加が残る() -> anyhow::Result<()> {
    let db = test_db();
    run(&db, SETUP)?;
    edit_participants(&db, &["x"])?;
    // 控えを作る時点で、全体の最後の履歴は別の作品の行。
    run(
        &db,
        "INSERT INTO projects(id,title) VALUES('other','他');
         INSERT INTO undo_journal(id,project_id,surface,entity_kind,entity_id,op_kind,
           base_version,result_version)
         VALUES('other-last','other','manual','event','z','update',0,0);",
    )?;
    let receipt = capture(&db, "codex-entry", "x")?;
    delete_entry(&db)?;
    record_codex(&db, &receipt)?;
    let added = edit_participants(&db, &["y"])?;
    run(&db, "DELETE FROM projects WHERE id='other'")?;
    let new_id = restore(&db, restore_request("item"))?.new_id;

    replay(&db, &added, "undo")?;
    assert_eq!(participants(&db)?, new_id);
    Ok(())
}

/// 形の違う行を 1 行置いて復元し、本文と参加が戻り、その行はそのままであることを確かめる。
fn restore_beside_row(kind: &str, raw: &str) -> anyhow::Result<()> {
    let db = test_db();
    run(&db, SETUP)?;
    edit_participants(&db, &["x"])?;
    let receipt = capture(&db, "codex-entry", "x")?;
    delete_entry(&db)?;
    record_codex(&db, &receipt)?;
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO undo_journal(id,project_id,surface,entity_kind,entity_id,op_kind,
               before_json,after_json,base_version,result_version)
             VALUES('odd','default-project','manual',?1,'e','update',?2,?2,0,0)",
            [kind, raw],
        )?;
        Ok(())
    })?;

    let result = restore(&db, restore_request("item"))?;
    let new_id = result.new_id;
    let body = format!("SELECT count(*) FROM codex_entries WHERE id='{new_id}'");
    assert_eq!(one::<i64>(&db, &body)?, 1, "{kind} {raw}");
    assert_eq!(participants(&db)?, new_id, "{kind} {raw}");
    let kept: String = one(
        &db,
        "SELECT before_json || after_json FROM undo_journal WHERE id='odd'",
    )?;
    assert_eq!(kept, format!("{raw}{raw}"));
    Ok(())
}

#[test]
fn 出来事の履歴に配列や文字列の行があっても本文と参加を復元する() -> anyhow::Result<()> {
    restore_beside_row("event", "[1]")?;
    restore_beside_row("event", "\"文字\"")
}

#[test]
fn 一括編集の履歴に配列や文字列の行があっても本文と参加を復元する() -> anyhow::Result<()> {
    restore_beside_row("chronicle_bulk", "[1]")?;
    restore_beside_row("chronicle_bulk", "\"文字\"")
}

fn edit_reveal(db: &Database, scene: &str) -> anyhow::Result<Value> {
    let base: i64 = one(db, "SELECT version FROM events WHERE id='e'")?;
    crate::agent_writes::agent_event_update_impl(
        db,
        serde_json::from_value(json!({
            "projectId": PROJECT, "sessionId": "session", "surface": "manual",
            "eventId": "e", "baseVersion": base, "revealSceneId": scene
        }))?,
    )
}

#[test]
fn 削除後の開示の編集を往復しても戻した開示が残る() -> anyhow::Result<()> {
    let db = test_db();
    run(
        &db,
        "INSERT INTO tree_nodes(id,project_id,node_type) VALUES
           ('old-scene','default-project','scene'),('next','default-project','scene');
         INSERT INTO events(id,project_id,title,ordinal,reveal_scene_id)
           VALUES('e','default-project','出来事','a0','old-scene');",
    )?;
    let receipt = capture(&db, "scene", "old-scene")?;
    run(&db, "DELETE FROM tree_nodes WHERE id='old-scene'")?;
    let mut request = serde_json::to_value(scene_structure_payload("item"))?;
    request["linkReceiptId"] = receipt["receiptId"].clone();
    create(&db, serde_json::from_value(request)?)?;
    let moved = edit_reveal(&db, "next")?;
    replay(&db, &moved, "undo")?;

    let new_id = restore(&db, restore_request("item"))?.new_id;
    let reveal = "SELECT ifnull(reveal_scene_id,'') FROM events WHERE id='e'";
    assert_eq!(one::<String>(&db, reveal)?, new_id);
    replay(&db, &moved, "redo")?;
    assert_eq!(one::<String>(&db, reveal)?, "next");
    replay(&db, &moved, "undo")?;
    assert_eq!(one::<String>(&db, reveal)?, new_id);
    Ok(())
}
