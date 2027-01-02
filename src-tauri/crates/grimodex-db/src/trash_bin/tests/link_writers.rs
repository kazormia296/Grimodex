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
    record_codex_as(db, "item", receipt)
}

fn record_codex_as(db: &Database, item: &str, receipt: &Value) -> anyhow::Result<()> {
    let payload = structure_payload(
        item,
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

pub(super) fn mutate_codex(db: &Database, operation: &str, extra: Value) -> anyhow::Result<Value> {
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
fn 復元前に開いた場面の本文を保存しても戻した視点と場所は残る() -> anyhow::Result<()> {
    let db = test_db();
    run(&db, SETUP)?;
    run(
        &db,
        "INSERT INTO tree_nodes(id,project_id,node_type,pov_character_id,location_id,version,updated_at)
         VALUES ('s','default-project','scene','x','x',7,'2099-01-01T00:00:00Z')",
    )?;
    db.with_conn(|conn| {
        crate::narrative_extraction::ensure_scene_scope_binding_in_tx(
            conn,
            PROJECT,
            "s",
            "2099-01-01T00:00:00Z",
            crate::narrative_extraction::SceneScopeInit::UnknownRepairOrRestore,
        )
    })?;
    let receipt = capture(&db, "codex-entry", "x")?;
    delete_entry(&db)?;
    record_codex(&db, &receipt)?;
    let base: i64 = one(&db, "SELECT version FROM tree_nodes WHERE id='s'")?;
    let save = serde_json::from_value(json!({
        "projectId": PROJECT, "sceneId": "s", "sessionId": "session", "origin": "human",
        "requestId": "save", "eventUid": "save", "baseVersion": base, "includeSidecars": true,
        "updatedAt": "2100-01-01T00:00:00Z",
        "contentJson": json!({"type":"doc", "content":[{
            "type":"paragraph", "content":[{"type":"text", "text":"編集"}]
        }]}).to_string(),
        "charCount": 2, "docContentSize": 4, "unplacedBeatsDoc": "[]", "authorshipSpans": [],
        "foreshadowSetups": [], "foreshadowPayoffs": [], "foreshadowBaseVersions": {},
        "annotationAnchors": [], "beatMentions": [], "beatPovOverrides": []
    }))?;
    let transactions = "SELECT count(*) FROM narrative_change_transactions";
    let before: i64 = one(&db, transactions)?;
    let result = restore(&db, restore_request("item"))?;
    assert!(result.skipped_links.is_empty());
    assert_eq!(one::<i64>(&db, transactions)?, before + 1);
    let updated: String = one(&db, "SELECT updated_at FROM tree_nodes WHERE id='s'")?;
    let saved = crate::scene_body::save_scene_body_bundle(&db, save)?;
    assert_eq!(saved.content_version, base + 1);
    assert!(
        chrono::DateTime::parse_from_rfc3339(&updated)?
            > chrono::DateTime::parse_from_rfc3339("2099-01-01T00:00:00Z")?
    );
    for column in ["pov_character_id", "location_id"] {
        let sql = format!("SELECT {column} FROM tree_nodes WHERE id='s'");
        assert_eq!(one::<String>(&db, &sql)?, result.new_id);
    }
    Ok(())
}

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

pub(super) fn replay(db: &Database, edit: &Value, direction: &str) -> anyhow::Result<()> {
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

fn event_with_references() -> anyhow::Result<Database> {
    let db = test_db();
    run(&db, SETUP)?;
    run(
        &db,
        "UPDATE events SET primary_codex_id='x', location_codex_id='x' WHERE id='e'",
    )?;
    Ok(db)
}

fn trash_event_entry(db: &Database) -> anyhow::Result<()> {
    let receipt = capture(db, "codex-entry", "x")?;
    delete_entry(db)?;
    record_codex(db, &receipt)
}

fn check_event(db: &Database, title: &str, entry: &str) -> anyhow::Result<()> {
    let snapshot = db.with_conn(|conn| crate::agent_writes::collect_event_snapshot(conn, "e"))?;
    let event = &snapshot["eventData"];
    assert_eq!(event["title"], title);
    assert_eq!(event["primaryCodexId"], entry);
    assert_eq!(event["locationCodexId"], entry);
    Ok(())
}

#[test]
fn 主役と場所の復元後に題名を編集し削除前まで取り消せる() -> anyhow::Result<()> {
    let db = event_with_references()?;
    let first = edit_title(&db, "削除前")?;
    trash_event_entry(&db)?;
    let entry = restore(&db, restore_request("item"))?.new_id;
    let last = edit_title(&db, "復元後")?;
    check_event(&db, "復元後", &entry)?;
    replay(&db, &last, "undo")?;
    check_event(&db, "削除前", &entry)?;
    replay(&db, &first, "undo")?;
    check_event(&db, "出来事", &entry)
}

#[test]
fn 主役と場所の削除と復元の間の題名編集を取り消してやり直せる() -> anyhow::Result<()> {
    let db = event_with_references()?;
    trash_event_entry(&db)?;
    let edit = edit_title(&db, "間の編集")?;
    let entry = restore(&db, restore_request("item"))?.new_id;
    check_event(&db, "間の編集", &entry)?;
    replay(&db, &edit, "undo")?;
    check_event(&db, "出来事", &entry)?;
    replay(&db, &edit, "redo")?;
    check_event(&db, "間の編集", &entry)
}

#[test]
fn 主役と場所が参加者でも復元後に題名編集を取り消せる() -> anyhow::Result<()> {
    let db = event_with_references()?;
    edit_participants(&db, &["x"])?;
    trash_event_entry(&db)?;
    let edit = edit_title(&db, "間の編集")?;
    let entry = restore(&db, restore_request("item"))?.new_id;
    check_event(&db, "間の編集", &entry)?;
    assert_eq!(participants(&db)?, entry);
    replay(&db, &edit, "undo")?;
    check_event(&db, "出来事", &entry)?;
    assert_eq!(participants(&db)?, entry);
    Ok(())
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

fn record_scene(db: &Database, receipt: &Value) -> anyhow::Result<()> {
    let mut request = serde_json::to_value(scene_structure_payload("item"))?;
    request["linkReceiptId"] = receipt["receiptId"].clone();
    create(db, serde_json::from_value(request)?)?;
    Ok(())
}

/// 参加者の番号を、`participants` と同じ並びの文字列にする。
fn listed(ids: &[&str]) -> String {
    let mut ids = ids.to_vec();
    ids.sort_unstable();
    ids.join(",")
}

/// `roles` と同じ並びの文字列にする。
fn listed_roles(rows: &[(&str, &str)]) -> String {
    let mut rows = rows.to_vec();
    rows.sort_unstable();
    rows.iter()
        .map(|(id, role)| format!("{id}:{role}"))
        .collect::<Vec<_>>()
        .join(",")
}

/// 控えの目印の行だけを消す。
fn delete_mark_row(db: &Database) -> anyhow::Result<()> {
    let deleted = db.with_conn(|conn| {
        Ok(conn.execute(
            "DELETE FROM undo_journal WHERE id IN
               (SELECT json_extract(rows_json,'$.journal_mark') FROM trash_link_snapshots)",
            [],
        )?)
    })?;
    assert_eq!(deleted, 1);
    Ok(())
}

#[test]
fn 目印の行が無くても削除後の編集の往復で戻した参加が残る() -> anyhow::Result<()> {
    let db = test_db();
    run(&db, SETUP)?;
    edit_participants(&db, &["x"])?;
    let receipt = capture(&db, "codex-entry", "x")?;
    delete_entry(&db)?;
    record_codex(&db, &receipt)?;
    let added = edit_participants(&db, &["y"])?;
    delete_mark_row(&db)?;
    let new_id = restore(&db, restore_request("item"))?.new_id;
    let both = listed(&[&new_id, "y"]);

    replay(&db, &added, "undo")?;
    assert_eq!(participants(&db)?, new_id);
    replay(&db, &added, "redo")?;
    assert_eq!(participants(&db)?, both);
    replay(&db, &added, "undo")?;
    assert_eq!(participants(&db)?, new_id);
    Ok(())
}

const TWO_SCENES: &str = "
    INSERT INTO tree_nodes(id,project_id,node_type) VALUES
      ('old-scene','default-project','scene'),('next','default-project','scene');
    INSERT INTO events(id,project_id,title,ordinal) VALUES('e','default-project','出来事','a0');";

#[test]
fn 目印の行が無くても削除後の編集の往復で戻した開示が残る() -> anyhow::Result<()> {
    let db = test_db();
    run(&db, TWO_SCENES)?;
    // 目印になる行は、この出来事の変更の記録に関わらないものにする。
    run(
        &db,
        "UPDATE events SET reveal_scene_id='old-scene';
         INSERT INTO undo_journal(id,project_id,surface,entity_kind,entity_id,op_kind,
           base_version,result_version)
         VALUES('mark','default-project','manual','event','z','update',0,0);",
    )?;
    let receipt = capture(&db, "scene", "old-scene")?;
    run(&db, "DELETE FROM tree_nodes WHERE id='old-scene'")?;
    record_scene(&db, &receipt)?;
    let moved = edit_reveal(&db, "next")?;
    replay(&db, &moved, "undo")?;
    delete_mark_row(&db)?;
    let new_id = restore(&db, restore_request("item"))?.new_id;
    let reveal = "SELECT ifnull(reveal_scene_id,'') FROM events WHERE id='e'";

    replay(&db, &moved, "redo")?;
    assert_eq!(one::<String>(&db, reveal)?, "next");
    replay(&db, &moved, "undo")?;
    assert_eq!(one::<String>(&db, reveal)?, new_id);
    Ok(())
}

/// 目印の行が無い控えは、残る行を全部目印より後として扱う。期限切れが 256 件以下の時を固定する。
#[test]
fn 期限の掃除で目印の行が無くなった時は目印以前の行も残らない() -> anyhow::Result<()> {
    let db = test_db();
    run(&db, SETUP)?;
    edit_title(&db, "目印より前")?;
    edit_participants(&db, &["x"])?;
    let receipt = capture(&db, "codex-entry", "x")?;
    let mark: i64 = one(
        &db,
        "SELECT j.rowid FROM undo_journal j JOIN trash_link_snapshots s
           ON j.id=json_extract(s.rows_json,'$.journal_mark')",
    )?;
    run(
        &db,
        "UPDATE undo_journal SET created_at=datetime('now','-91 days')",
    )?;
    delete_entry(&db)?;
    record_codex(&db, &receipt)?;
    let added = edit_participants(&db, &["y"])?;

    db.prune_old_logs_for_workspace_maintenance(90)?;
    let older = format!("SELECT count(*) FROM undo_journal WHERE rowid<={mark}");
    assert_eq!(one::<i64>(&db, &older)?, 0);

    let new_id = restore(&db, restore_request("item"))?.new_id;
    replay(&db, &added, "undo")?;
    assert_eq!(participants(&db)?, new_id);
    Ok(())
}

/// 項目 x を削除して取り消す。削除の控えは記録に残す。
fn delete_and_undo_entry(db: &Database) -> anyhow::Result<()> {
    undo_entry_after(db, "lore", |receipt| record_codex(db, receipt))?;
    Ok(())
}

fn undo_entry_after(
    db: &Database,
    kind: &str,
    after_delete: impl FnOnce(&Value) -> anyhow::Result<()>,
) -> anyhow::Result<Value> {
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
    let base: i64 = one(db, "SELECT version FROM codex_entries WHERE id='x'")?;
    let remove = context(json!({
        "origin": "human", "authorityRoute": "human-direct", "caller": "human-ui",
        "controls": ["runtime-policy","actor-context","typed-writer","occ","change-event",
                     "change-feed"],
        "entryId": "x", "baseVersion": base, "collectLinks": true
    }));
    let deleted = crate::agent_writes::renderer_codex_delete_wire_impl(
        db,
        serde_json::from_value(remove.clone())?,
        authority(&remove)?,
    )?;
    let receipt = &deleted["linkSnapshot"];
    after_delete(receipt)?;
    let recreate = context(json!({
        "origin": "undo", "authorityRoute": "history-replay", "caller": "history-controller",
        "controls": ["original-transaction","journal-lineage","typed-writer","occ",
                     "change-event","change-feed"],
        "originalTransactionId": deleted["maintenanceTransactionId"],
        "undoJournalId": deleted["undoJournalId"],
        "entryId": "x", "typeSlug": kind, "name": "項目", "authorshipSpans": [],
        "linkReceiptId": receipt["receiptId"]
    }));
    crate::agent_writes::renderer_codex_create_wire_impl(
        db,
        serde_json::from_value(recreate.clone())?,
        authority(&recreate)?,
    )
}

#[test]
fn codex_undo_references_参照と参加を戻し子を二度付けない() -> anyhow::Result<()> {
    let db = event_with_references()?;
    run(&db, "INSERT INTO tree_nodes(id,project_id,node_type,pov_character_id) VALUES('s','default-project','scene','x');
        INSERT INTO event_participants VALUES('e','x','参加');
        UPDATE codex_entries SET parent_id='x' WHERE id='y';")?;
    db.with_conn(|conn| {
        crate::narrative_extraction::ensure_scene_scope_binding_in_tx(
            conn,
            PROJECT,
            "s",
            "2026-12-25T00:00:00Z",
            crate::narrative_extraction::SceneScopeInit::UnknownRepairOrRestore,
        )
    })?;
    let undone = undo_entry_after(&db, "lore", |_| Ok(()))?;
    let check = |result: &Value, cycle: i64| -> anyhow::Result<()> {
        assert_eq!(result["skippedLinks"], json!([]));
        check_event(&db, "出来事", "x")?;
        assert_eq!(participants(&db)?, "x");
        assert_eq!(one::<String>(&db, "SELECT pov_character_id FROM tree_nodes WHERE id='s'")?, "x");
        assert_eq!(one::<i64>(&db, "SELECT version FROM codex_entries WHERE id='y' AND parent_id='x'")?, cycle);
        assert_eq!(one::<i64>(&db, "SELECT count(*) FROM narrative_change_events
            WHERE object_key_json->>'entryId'='y' AND mutation_kind='update'")?, cycle * 2);
        Ok(())
    };
    let original: String = one(&db, "SELECT id FROM narrative_change_transactions WHERE source_domain='entry.delete' AND cause_kind='forward'")?;
    let replay = |direction: &str| json!({
        "requestId":direction,"eventUid":direction,"projectId":PROJECT,"sessionId":"session",
        "surface":"manual","origin":direction,"authorityRoute":"history-replay","caller":"history-controller",
        "controls":["original-transaction","journal-lineage","typed-writer","occ","change-event","change-feed"],
        "originalTransactionId":original,"undoJournalId":undone["undoJournalId"],"entryId":"x"
    });
    let mut remove = replay("redo");
    remove["baseVersion"] = undone["version"].clone();
    remove["collectLinks"] = json!(true);
    check(&undone, 1)?;
    let redo = crate::agent_writes::renderer_codex_delete_wire_impl(
        &db, serde_json::from_value(remove.clone())?, serde_json::from_value(remove)?,
    )?;
    let mut create = replay("undo");
    create["linkReceiptId"] = redo["linkSnapshot"]["receiptId"].clone();
    create["typeSlug"] = json!("lore");
    create["name"] = json!("項目");
    create["authorshipSpans"] = json!([]);
    let again = crate::agent_writes::renderer_codex_create_wire_impl(
        &db, serde_json::from_value(create.clone())?, serde_json::from_value(create)?,
    )?;
    check(&again, 2)?;
    Ok(())
}

#[test]
fn codex_undo_作者が移した子と主役には書かず空の場所だけを戻す() -> anyhow::Result<()> {
    let db = event_with_references()?;
    run(&db, "INSERT INTO codex_entries(id,project_id,type,parent_id)
        VALUES('child','default-project','lore','x')")?;
    let undone = undo_entry_after(&db, "lore", |_| {
        crate::agent_writes::agent_codex_update_impl(&db, serde_json::from_value(json!({
            "projectId":PROJECT,"sessionId":"session","surface":"manual","entryId":"child",
            "baseVersion":0,"parentId":"y"
        }))?)?;
        crate::agent_writes::agent_event_update_impl(&db, serde_json::from_value(json!({
            "projectId":PROJECT,"sessionId":"session","surface":"manual","eventId":"e",
            "baseVersion":0,"primaryCodexId":"y"
        }))?)?;
        Ok(())
    })?;
    assert_eq!(one::<String>(&db, "SELECT parent_id FROM codex_entries WHERE id='child'")?, "y");
    assert_eq!(one::<String>(&db, "SELECT primary_codex_id FROM events WHERE id='e'")?, "y");
    assert_eq!(one::<String>(&db, "SELECT location_codex_id FROM events WHERE id='e'")?, "x");
    let skipped = undone["skippedLinks"].as_array().expect("skipped");
    assert_eq!(skipped.len(), 2);
    for kind in ["childEntry", "eventPrimary"] {
        assert!(skipped.iter().any(|r| r["kind"] == kind && r["count"] == 1));
    }
    Ok(())
}

fn patch_pov(db: &Database, pov: Value, undo: Option<&Value>) -> anyhow::Result<Value> {
    let id = uuid::Uuid::new_v4().to_string();
    let base: i64 = one(db, "SELECT version FROM tree_nodes WHERE id='s'")?;
    crate::domain_writes::tree_node_patch(
        db,
        serde_json::from_value(json!({
            "projectId":PROJECT,"sessionId":"session","requestId":id,"eventUid":id,"nodeId":"s",
            "patch":{"povCharacterId":pov},"baseVersion":base,"bumpVersion":true,
            "updatedAt":"2026-12-26T00:00:00Z","origin":if undo.is_some() {"undo"} else {"human"},
            "originalTransactionId":undo.map(|edit| &edit["__writeReceipt"]["maintenanceTransactionId"]),
            "undoJournalId":undo.map(|edit| &edit["__writeReceipt"]["undoJournalId"])
        }))?,
    )
}

/// 削除の後に子・主役・視点を別の項目へ付け替え、その付け替えも取り消してから削除を取り消す。
/// `redone` では付け替えをやり直し、付け替え先を消して欄を空にする。
fn undo_entry_after_moves(redone: bool) -> anyhow::Result<(Database, Value)> {
    let db = event_with_references()?;
    run(&db, "INSERT INTO codex_entries(id,project_id,type,parent_id)
            VALUES('child','default-project','lore','x');
        INSERT INTO tree_nodes(id,project_id,node_type,pov_character_id) VALUES('s','default-project','scene','x');")?;
    db.with_conn(|conn| {
        crate::narrative_extraction::ensure_scene_scope_binding_in_tx(
            conn,
            PROJECT,
            "s",
            "2026-12-25T00:00:00Z",
            crate::narrative_extraction::SceneScopeInit::UnknownRepairOrRestore,
        )
    })?;
    let undone = undo_entry_after(&db, "lore", |_| {
        let child = crate::agent_writes::agent_codex_update_impl(&db, serde_json::from_value(json!({
            "projectId":PROJECT,"sessionId":"session","surface":"manual","entryId":"child",
            "baseVersion":one::<i64>(&db, "SELECT version FROM codex_entries WHERE id='child'")?,
            "parentId":"y"
        }))?)?;
        let event = crate::agent_writes::agent_event_update_impl(&db, serde_json::from_value(json!({
            "projectId":PROJECT,"sessionId":"session","surface":"manual","eventId":"e",
            "baseVersion":one::<i64>(&db, "SELECT version FROM events WHERE id='e'")?,
            "primaryCodexId":"y"
        }))?)?;
        let scene = patch_pov(&db, json!("y"), None)?;
        if !redone {
            patch_pov(&db, Value::Null, Some(&scene))?;
        }
        for edit in [&event, &child] {
            replay(&db, edit, "undo")?;
            if redone {
                replay(&db, edit, "redo")?;
            }
        }
        if redone {
            let base: i64 = one(&db, "SELECT version FROM codex_entries WHERE id='y'")?;
            crate::agent_writes::agent_codex_delete_impl(&db, serde_json::from_value(json!({
                "projectId":PROJECT,"sessionId":"session","surface":"manual","entryId":"y",
                "baseVersion":base
            }))?)?;
        }
        Ok(())
    })?;
    Ok((db, undone))
}

const MOVED: [&str; 3] = [
    "SELECT parent_id FROM codex_entries WHERE id='child'",
    "SELECT primary_codex_id FROM events WHERE id='e'",
    "SELECT pov_character_id FROM tree_nodes WHERE id='s'",
];

#[test]
fn codex_undo_付け替えも取り消した後は元の子と主役と視点に戻す() -> anyhow::Result<()> {
    let (db, undone) = undo_entry_after_moves(false)?;
    for sql in MOVED {
        assert_eq!(one::<Option<String>>(&db, sql)?.as_deref(), Some("x"), "{sql}");
    }
    assert_eq!(undone["skippedLinks"], json!([]));
    Ok(())
}

#[test]
fn codex_undo_付け替え先が消えた子と主役と視点には元の値を書かない() -> anyhow::Result<()> {
    let (db, undone) = undo_entry_after_moves(true)?;
    for sql in MOVED {
        assert_eq!(one::<Option<String>>(&db, sql)?, None, "{sql}");
    }
    assert_eq!(one::<String>(&db, "SELECT location_codex_id FROM events WHERE id='e'")?, "x");
    let skipped = undone["skippedLinks"].as_array().expect("skipped");
    assert_eq!(skipped.len(), 3, "{skipped:?}");
    for kind in ["childEntry", "eventPrimary", "povCharacter"] {
        assert!(skipped.iter().any(|r| r["kind"] == kind && r["reason"] == "notRestored" && r["count"] == 1));
    }
    Ok(())
}

#[test]
fn codex_delete_タイプ変更前の値は取り消しで戻しゴミ箱では知らせる() -> anyhow::Result<()> {
    let db = test_db();
    run(
        &db,
        "INSERT INTO codex_entries(id,project_id,type,name)
                VALUES('x','default-project','character','項目');
              INSERT INTO codex_detail_definitions(id,project_id,type_slug,name)
                VALUES('d','default-project','character','定義');
              INSERT INTO codex_detail_values(id,entry_id,definition_id,value,version)
                VALUES('v','x','d','内容',2);
              UPDATE codex_entries SET type='location' WHERE id='x';",
    )?;
    let undone = undo_entry_after(&db, "location", |receipt| {
        let mut item = structure_payload(
            "item",
            "codex-entry",
            json!({
                "originalId":"x", "name":"項目", "category":"location", "contextMode":"hidden"
            }),
        );
        item.link_receipt_id = receipt["receiptId"].as_str().map(str::to_owned);
        create(&db, item)?;
        Ok(())
    })?;
    assert_eq!(undone["skippedLinks"], json!([]));
    assert_eq!(one::<i64>(&db, "SELECT count(*) FROM codex_detail_values WHERE entry_id='x' AND value='内容' AND version=2")?, 1);
    let copy = restore(&db, restore_request("item"))?;
    assert_eq!(
        serde_json::to_value(copy.skipped_links)?,
        json!([{"kind":"detail","reason":"mismatch","count":1}])
    );
    assert_eq!(
        one::<i64>(&db, "SELECT count(*) FROM codex_detail_values")?,
        1
    );
    Ok(())
}

#[test]
fn codex_delete_本文だけの項目を復元して取り消しても知らせない() -> anyhow::Result<()> {
    let db = test_db();
    run(&db, SETUP)?;
    let body = r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"本文"}]}]}"#;
    db.with_conn(|conn| {
        conn.execute("UPDATE codex_entries SET content=?1 WHERE id='x'", [body])?;
        Ok(())
    })?;
    let undone = undo_entry_after(&db, "lore", |receipt| {
        assert_eq!(receipt["count"], 0);
        let mut item = structure_payload(
            "item",
            "codex-entry",
            json!({"originalId":"x", "name":"項目", "category":"lore", "body":body, "contextMode":"hidden"}),
        );
        item.link_receipt_id = receipt["receiptId"].as_str().map(str::to_owned);
        create(&db, item)?;
        let copy = restore(&db, restore_request("item"))?;
        assert!(copy.skipped_links.is_empty());
        Ok(())
    })?;
    assert_eq!(undone["linksExpired"], false);
    assert_eq!(undone["skippedLinks"], json!([]));
    Ok(())
}

#[test]
fn codex_delete_全件を見送って復元して取り消しても知らせない() -> anyhow::Result<()> {
    let db = test_db();
    run(&db, SETUP)?;
    run(
        &db,
        "INSERT INTO event_participants VALUES('e','x','参加');
         UPDATE codex_detail_definitions SET type_slug='character' WHERE id='d';
         INSERT INTO codex_detail_values(id,entry_id,definition_id,value) VALUES('v','x','d','内容');",
    )?;
    let undone = undo_entry_after(&db, "lore", |receipt| {
        assert_eq!(receipt["count"], 2);
        record_codex(&db, receipt)?;
        run(&db, "DELETE FROM events WHERE id='e'")?;
        let copy = restore(&db, restore_request("item"))?;
        assert_eq!(
            serde_json::to_value(copy.skipped_links)?,
            json!([
                {"kind":"detail","reason":"mismatch","count":1},
                {"kind":"participant","reason":"missing","count":1}
            ])
        );
        Ok(())
    })?;
    assert_eq!(undone["linksExpired"], false);
    assert_eq!(undone["skippedLinks"], json!([]));
    Ok(())
}

#[test]
fn codex_delete_ゴミ箱から復元して取り消すと写しの紐づけを一度知らせる() -> anyhow::Result<()> {
    let db = test_db();
    run(&db, SETUP)?;
    run(&db, "INSERT INTO event_participants VALUES('e','x','参加')")?;
    let undone = undo_entry_after(&db, "lore", |receipt| {
        record_codex(&db, receipt)?;
        let copy = restore(&db, restore_request("item"))?;
        assert_eq!(participants(&db)?, copy.new_id);
        Ok(())
    })?;
    assert_eq!(undone["linksExpired"], false);
    assert_eq!(
        undone["skippedLinks"],
        json!([{"kind":"unknown","reason":"notRestored","count":1}])
    );
    Ok(())
}

/// 1 回目の削除を取り消してから参加を編集し、もう一度削除して、2 件の記録を順に復元する。
fn two_records_then_replay(order: [&str; 2]) -> anyhow::Result<()> {
    let db = test_db();
    run(&db, SETUP)?;
    let joined = edit_roles(&db, &[("x", "旧")])?;
    let recast = edit_roles(&db, &[("x", "語り手")])?;

    delete_and_undo_entry(&db)?;
    assert_eq!(roles(&db)?, "x:語り手");

    let added = edit_roles(&db, &[("x", "語り手"), ("y", "相手役")])?;
    let receipt = capture(&db, "codex-entry", "x")?;
    delete_entry(&db)?;
    record_codex_as(&db, "item2", &receipt)?;

    let first = restore(&db, restore_request(order[0]))?.new_id;
    let second = restore(&db, restore_request(order[1]))?.new_id;
    let copies = |role| listed_roles(&[(&first, role), (&second, role)]);
    let with_peer = listed_roles(&[(&first, "語り手"), (&second, "語り手"), ("y", "相手役")]);
    assert_eq!(roles(&db)?, with_peer);

    replay(&db, &added, "undo")?;
    assert_eq!(roles(&db)?, copies("語り手"));
    replay(&db, &recast, "undo")?;
    assert_eq!(roles(&db)?, copies("旧"));
    replay(&db, &joined, "undo")?;
    assert_eq!(roles(&db)?, "");
    replay(&db, &joined, "redo")?;
    assert_eq!(roles(&db)?, copies("旧"));
    replay(&db, &recast, "redo")?;
    assert_eq!(roles(&db)?, copies("語り手"));
    replay(&db, &added, "redo")?;
    assert_eq!(roles(&db)?, with_peer);
    Ok(())
}

#[test]
fn 同じ項目の記録を削除の順に復元すると両方の写しが履歴に入る() -> anyhow::Result<()> {
    two_records_then_replay(["item", "item2"])
}

#[test]
fn 同じ項目の記録を逆の順に復元しても両方の写しが履歴に入る() -> anyhow::Result<()> {
    two_records_then_replay(["item2", "item"])
}

fn bulk_delete_event(db: &Database) -> anyhow::Result<Value> {
    bulk_event(db, json!({"kind": "eventDelete"}))
}

fn bulk_event(db: &Database, mut operation: Value) -> anyhow::Result<Value> {
    let base: i64 = one(db, "SELECT version FROM events WHERE id='e'")?;
    operation["eventId"] = json!("e");
    operation["baseVersion"] = json!(base);
    crate::chronicle_bulk::agent_chronicle_bulk_mutate_impl(
        db,
        serde_json::from_value(json!({
            "requestId": uuid::Uuid::new_v4().to_string(), "projectId": PROJECT,
            "sessionId": "session", "surface": "manual",
            "operations": [operation]
        }))?,
    )
    .and_then(|result| Ok(serde_json::to_value(result)?))
}

#[test]
fn 削除と復元の間の一括レーン割当を取り消してやり直しても主役が残る() -> anyhow::Result<()> {
    let db = event_with_references()?;
    run(&db, "UPDATE events SET lane_group='組' WHERE id='e'")?;
    trash_event_entry(&db)?;
    let edit = bulk_event(
        &db,
        json!({"kind": "eventSetLane", "primaryCodexId": null, "laneGroup": null}),
    )?;
    let entry = restore(&db, restore_request("item"))?.new_id;
    let group = "SELECT lane_group FROM events WHERE id='e'";
    check_event(&db, "出来事", &entry)?;
    replay(&db, &edit, "undo")?;
    check_event(&db, "出来事", &entry)?;
    assert_eq!(one::<String>(&db, group)?, "組");
    replay(&db, &edit, "redo")?;
    check_event(&db, "出来事", &entry)?;
    assert_eq!(one::<Option<String>>(&db, group)?, None);
    Ok(())
}

#[test]
fn 削除前の一括レーン割当を取り消してやり直すと復元した項目が主役になる() -> anyhow::Result<()> {
    let db = test_db();
    run(&db, SETUP)?;
    let edit = bulk_event(
        &db,
        json!({"kind": "eventSetLane", "primaryCodexId": "x", "laneGroup": null}),
    )?;
    trash_event_entry(&db)?;
    let entry = restore(&db, restore_request("item"))?.new_id;
    let primary = "SELECT primary_codex_id FROM events WHERE id='e'";
    assert_ne!(entry, "x");
    assert_eq!(one::<String>(&db, primary)?, entry);
    replay(&db, &edit, "undo")?;
    assert_eq!(one::<Option<String>>(&db, primary)?, None);
    replay(&db, &edit, "redo")?;
    assert_eq!(one::<String>(&db, primary)?, entry);
    Ok(())
}

fn table_rows(db: &Database, table: &str) -> anyhow::Result<Vec<Value>> {
    db.with_conn(|conn| {
        let mut stmt = conn.prepare(&format!("SELECT * FROM {table} ORDER BY rowid"))?;
        let mut rows = stmt.query([])?;
        let mut out = Vec::new();
        while let Some(row) = rows.next()? {
            out.push(super::super::links::read_row(row).expect("readable row"));
        }
        Ok(out)
    })
}

/// 参加と版の欄を除いた写し。
fn without_participants_and_versions(value: &mut Value) {
    match value {
        Value::Object(map) => {
            for key in ["participants", "version", "lastVersion"] {
                map.remove(key);
            }
            map.values_mut().for_each(without_participants_and_versions);
        }
        Value::Array(rows) => rows.iter_mut().for_each(without_participants_and_versions),
        _ => {}
    }
}

#[test]
fn 復元が履歴で変えるのは参加と版だけで変更の記録の既存の行は変えない() -> anyhow::Result<()> {
    let db = test_db();
    run(&db, SETUP)?;
    run(
        &db,
        r#"UPDATE events SET note='覚え書き', detail='{"type":"doc"}' WHERE id='e'"#,
    )?;
    edit_participants(&db, &["x"])?;
    edit_title(&db, "改題")?;
    let receipt = capture(&db, "codex-entry", "x")?;
    delete_entry(&db)?;
    record_codex(&db, &receipt)?;
    edit_participants(&db, &["y"])?;
    let removed = bulk_delete_event(&db)?;
    replay(&db, &removed, "undo")?;
    let journal = table_rows(&db, "undo_journal")?;
    let changes = table_rows(&db, "change_events")?;
    assert!(!changes.is_empty());

    restore(&db, restore_request("item"))?;

    let journal_after = table_rows(&db, "undo_journal")?;
    assert_eq!(journal.len(), journal_after.len());
    let changes_after = table_rows(&db, "change_events")?;
    assert_eq!(changes_after[..changes.len()], changes[..]);
    let mut touched = std::collections::BTreeSet::new();
    for (mut before, mut after) in journal.into_iter().zip(journal_after) {
        for column in ["before_json", "after_json"] {
            let parse = |row: &Value| {
                row[column]
                    .as_str()
                    .map(serde_json::from_str::<Value>)
                    .transpose()
            };
            let (old, new) = (parse(&before)?, parse(&after)?);
            let kind = before["entity_kind"].as_str().expect("kind").to_owned();
            let people = |side: &Option<Value>| {
                side.as_ref().map(|side| {
                    let side = if kind == "chronicle_bulk" {
                        &side["events"][0]["snapshot"]
                    } else {
                        side
                    };
                    side["participants"].clone()
                })
            };
            if people(&old) != people(&new) {
                touched.insert(kind);
            }
            let [old, new] = [old, new].map(|side| {
                side.map(|mut side| {
                    without_participants_and_versions(&mut side);
                    side
                })
            });
            assert_eq!(old, new, "{column} {}", before["id"]);
        }
        for row in [&mut before, &mut after] {
            let row = row.as_object_mut().expect("row");
            for column in [
                "before_json",
                "after_json",
                "base_version",
                "result_version",
            ] {
                row.remove(column);
            }
        }
        assert_eq!(before, after);
    }
    assert_eq!(
        touched.into_iter().collect::<Vec<_>>(),
        ["chronicle_bulk", "event"]
    );
    Ok(())
}

#[test]
fn 作者が開示を空にした編集のやり直しは戻した値になる() -> anyhow::Result<()> {
    let db = test_db();
    run(&db, TWO_SCENES)?;
    run(&db, "UPDATE events SET reveal_scene_id='old-scene'")?;
    let receipt = capture(&db, "scene", "old-scene")?;
    run(&db, "DELETE FROM tree_nodes WHERE id='old-scene'")?;
    record_scene(&db, &receipt)?;
    edit_reveal(&db, "next")?;
    let cleared = edit_reveal(&db, "")?;
    let new_id = restore(&db, restore_request("item"))?.new_id;
    let reveal = "SELECT ifnull(reveal_scene_id,'') FROM events WHERE id='e'";
    assert_eq!(one::<String>(&db, reveal)?, new_id);

    replay(&db, &cleared, "undo")?;
    assert_eq!(one::<String>(&db, reveal)?, "next");
    replay(&db, &cleared, "redo")?;
    assert_eq!(one::<String>(&db, reveal)?, new_id);
    Ok(())
}

fn edit_author_reveal(db: &Database, scene: &str) -> anyhow::Result<Value> {
    let base: i64 = one(db, "SELECT version FROM events WHERE id='e'")?;
    let request = uuid::Uuid::new_v4().to_string();
    crate::agent_writes::agent_event_update_with_authority_impl(
        db,
        serde_json::from_value(json!({
            "projectId": PROJECT, "sessionId": "session", "surface": "manual",
            "eventId": "e", "baseVersion": base, "authorRevealSceneId": scene
        }))?,
        serde_json::from_value(json!({
            "requestId": request, "eventUid": request,
            "origin": "human", "authorityRoute": "human-direct", "caller": "human-ui",
            "controls": ["runtime-policy","actor-context","typed-writer","occ","change-event",
                         "change-feed"]
        }))?,
    )
}

#[test]
fn 削除後の作者の開示の編集を往復しても戻した開示が残る() -> anyhow::Result<()> {
    let db = test_db();
    run(&db, TWO_SCENES)?;
    run(&db, "UPDATE events SET author_reveal_scene_id='old-scene'")?;
    let receipt = capture(&db, "scene", "old-scene")?;
    run(&db, "DELETE FROM tree_nodes WHERE id='old-scene'")?;
    record_scene(&db, &receipt)?;
    let moved = edit_author_reveal(&db, "next")?;
    replay(&db, &moved, "undo")?;

    let new_id = restore(&db, restore_request("item"))?.new_id;
    let reveal = "SELECT ifnull(author_reveal_scene_id,'') || '/' || ifnull(reveal_scene_id,'')
                    FROM events WHERE id='e'";
    assert_eq!(one::<String>(&db, reveal)?, format!("{new_id}/"));
    replay(&db, &moved, "redo")?;
    assert_eq!(one::<String>(&db, reveal)?, "next/");
    replay(&db, &moved, "undo")?;
    assert_eq!(one::<String>(&db, reveal)?, format!("{new_id}/"));
    Ok(())
}

#[test]
fn 一括編集の写しにも戻した参加が入る() -> anyhow::Result<()> {
    let db = test_db();
    run(&db, SETUP)?;
    edit_participants(&db, &["x"])?;
    let receipt = capture(&db, "codex-entry", "x")?;
    delete_entry(&db)?;
    record_codex(&db, &receipt)?;
    let removed = bulk_delete_event(&db)?;
    replay(&db, &removed, "undo")?;
    let new_id = restore(&db, restore_request("item"))?.new_id;

    replay(&db, &removed, "redo")?;
    assert_eq!(one::<i64>(&db, "SELECT count(*) FROM events")?, 0);
    replay(&db, &removed, "undo")?;
    assert_eq!(participants(&db)?, new_id);
    Ok(())
}

#[test]
fn 一括編集の写しにも戻した開示が入る() -> anyhow::Result<()> {
    let db = test_db();
    run(&db, TWO_SCENES)?;
    run(
        &db,
        "UPDATE events SET reveal_scene_id='old-scene', author_reveal_scene_id='old-scene'",
    )?;
    let receipt = capture(&db, "scene", "old-scene")?;
    run(&db, "DELETE FROM tree_nodes WHERE id='old-scene'")?;
    record_scene(&db, &receipt)?;
    let removed = bulk_delete_event(&db)?;
    replay(&db, &removed, "undo")?;
    let new_id = restore(&db, restore_request("item"))?.new_id;

    replay(&db, &removed, "redo")?;
    replay(&db, &removed, "undo")?;
    let reveal = "SELECT reveal_scene_id || '/' || author_reveal_scene_id FROM events WHERE id='e'";
    assert_eq!(one::<String>(&db, reveal)?, format!("{new_id}/{new_id}"));
    Ok(())
}

#[test]
fn 写しの後の編集で写しだけを名指す側には次の写しを足さない() -> anyhow::Result<()> {
    let db = test_db();
    run(&db, SETUP)?;
    delete_and_undo_entry(&db)?;
    let first = restore(&db, restore_request("item"))?.new_id;
    // 履歴の時刻は秒までなので、ここまでの順を時刻でも離す。
    run(
        &db,
        "UPDATE undo_journal SET created_at=datetime('now','-2 hours');
         UPDATE trash_restored_ids SET created_at=datetime('now','-1 hour');",
    )?;
    let only = edit_participants(&db, &[&first])?;
    let joined = edit_participants(&db, &[&first, "x"])?;
    let receipt = capture(&db, "codex-entry", "x")?;
    delete_entry(&db)?;
    record_codex_as(&db, "item2", &receipt)?;
    let second = restore(&db, restore_request("item2"))?.new_id;
    let both = listed(&[&first, &second]);
    assert_eq!(participants(&db)?, both);

    replay(&db, &joined, "undo")?;
    assert_eq!(participants(&db)?, first);
    replay(&db, &only, "undo")?;
    assert_eq!(participants(&db)?, "");
    replay(&db, &only, "redo")?;
    assert_eq!(participants(&db)?, first);
    replay(&db, &joined, "redo")?;
    assert_eq!(participants(&db)?, both);
    Ok(())
}
