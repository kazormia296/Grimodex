#[path = "../test-support/adapter.rs"]
mod test_support;

use anyhow::Result;
use grimodex_db::{
    domain_writes::tree_node_create,
    foreshadow,
    revision_restore::{restore_scene_revision, RestoreSceneRevisionPayload},
    scene_body::save_scene_body_bundle,
    Database,
};
use serde_json::{from_value, json, Value};

const OLD: &str = r#"{"type":"doc","content":[{"type":"paragraph"}]}"#;

fn setup(id: &str) -> Value {
    json!({"type":"foreshadowSetup","attrs":{"setupId":id,"foreshadowId":"f"}})
}

fn text(s: &str, marks: Value) -> Value {
    json!({"type":"text","text":s,"marks":marks})
}

fn doc(nodes: Value) -> Value {
    json!({"type":"doc","content":[{"type":"paragraph","content":nodes}]})
}

fn fixture(nodes: Value) -> Result<(Database, RestoreSceneRevisionPayload)> {
    let db = test_support::current_schema_memory()?;
    let content = serde_json::to_string_pretty(&doc(nodes))?;
    tree_node_create(
        &db,
        from_value(json!({
            "id":"s", "projectId":"default-project", "requestId":"create", "sessionId":"session",
            "eventUid":"create", "origin":"human", "nodeType":"scene", "title":"場面",
            "sortOrder":"a0", "content":OLD
        }))?,
    )?;
    db.with_conn(|conn| {
        conn.execute_batch(
            "INSERT INTO foreshadows (id,project_id,title,created_at,updated_at)
             VALUES ('f','default-project','伏線',1,1);
             INSERT INTO foreshadow_setups
                (id,foreshadow_id,scene_id,from_pos,to_pos,kind,is_orphan,semantic_key,created_at,updated_at)
             VALUES ('a','f','s',4,5,'designated_existing',1,'key-a',1,1);",
        )?;
        conn.execute(
            "INSERT INTO content_versions (id,entity_type,entity_id,content,version_number,snapshot_type)
             VALUES ('rev','scene','s',?1,1,'auto')", [&content],
        )?;
        Ok(())
    })?;
    Ok((
        db,
        RestoreSceneRevisionPayload {
            request_id: "restore".into(),
            session_id: "session".into(),
            project_id: "default-project".into(),
            entity_id: "s".into(),
            entity_type: "scene".into(),
            revision_id: "rev".into(),
            current_content: OLD.into(),
            content,
            expected_version: 0,
            char_count: 3,
            placed_beat_preview: None,
        },
    ))
}

fn resolve(db: &Database, action: &str, setup_id: &str) -> Result<Value> {
    let version: i64 = read(db, "SELECT version FROM foreshadows WHERE id='f'")?;
    let request = format!("{action}-{setup_id}");
    foreshadow::resolve_orphan(
        db,
        from_value(json!({
            "projectId":"default-project", "setupId":setup_id, "baseVersion":version, "action":action,
            "sceneId":"s", "fromPos":1, "toPos":2,
            "requestId":request, "sessionId":"session", "eventUid":request, "origin":"human"
        }))?,
    )
}

fn discard(db: &Database) -> Result<()> {
    resolve(db, "discard", "a")?;
    Ok(())
}

fn read<T: rusqlite::types::FromSql>(db: &Database, sql: &str) -> Result<T> {
    db.with_conn(|conn| Ok(conn.query_row(sql, [], |row| row.get(0))?))
}

fn body(db: &Database) -> Result<String> {
    read(db, "SELECT content FROM tree_nodes WHERE id='s'")
}

fn marked() -> Value {
    json!([text("abc", json!([setup("a")]))])
}

#[test]
fn discarded_setup_stays_gone_after_restore_retry_and_save() -> Result<()> {
    let (db, request) = fixture(marked())?;
    discard(&db)?;
    let restored = restore_scene_revision(&db, request.clone())?;
    let content = body(&db)?;
    let parsed: Value = serde_json::from_str(&content)?;
    assert_eq!(parsed, doc(json!([{"type":"text","text":"abc"}])));
    assert_eq!(read::<String>(&db, "SELECT payload FROM state_snapshots WHERE entity_id='s' ORDER BY anchor_sequence DESC LIMIT 1")?, content);
    let replay = restore_scene_revision(&db, request.clone())?;
    assert!(replay.replayed);
    assert_eq!(
        replay,
        grimodex_db::revision_restore::RestoreSceneRevisionResult {
            replayed: true,
            ..restored
        }
    );
    assert_eq!(
        read::<String>(&db, "SELECT content FROM content_versions WHERE id='rev'")?,
        request.content
    );
    assert_eq!(
        read::<i64>(&db, "SELECT count(*) FROM content_versions")?,
        2
    );

    // 通常の保存と同じく、復元された本文の印から設置の一覧を作る。
    let setups: Vec<_> = parsed["content"][0]["content"][0]["marks"].as_array().into_iter().flatten()
        .filter(|mark| mark["type"] == "foreshadowSetup")
        .map(|mark| json!({"id":mark["attrs"]["setupId"],"foreshadowId":mark["attrs"]["foreshadowId"],"fromPos":1,"toPos":4,"baseVersion":1}))
        .collect();
    save_scene_body_bundle(
        &db,
        from_value(json!({
            "projectId":"default-project", "sceneId":"s", "requestId":"save", "sessionId":"session",
            "eventUid":"save", "origin":"human", "baseVersion":replay.version, "updatedAt":"2026-12-01T00:00:00Z",
            "contentJson":content, "charCount":3, "docContentSize":5, "unplacedBeatsDoc":"[]",
            "includeSidecars":true, "authorshipSpans":[], "foreshadowSetups":setups, "foreshadowPayoffs":[],
            "foreshadowBaseVersions":{"f":1}, "annotationAnchors":[], "beatMentions":[], "beatPovOverrides":[]
        }))?,
    )?;
    assert_eq!(
        read::<i64>(&db, "SELECT count(*) FROM foreshadow_setups")?,
        0
    );
    Ok(())
}

#[test]
fn orphan_is_realigned_without_reserializing_the_revision() -> Result<()> {
    let (db, request) = fixture(marked())?;
    restore_scene_revision(&db, request.clone())?;
    assert_eq!(body(&db)?, request.content);
    assert_eq!(read::<i64>(&db, "SELECT count(*) FROM foreshadow_setups WHERE id='a' AND is_orphan=0 AND from_pos=1 AND to_pos=4")?, 1);
    Ok(())
}

#[test]
fn deleted_foreshadow_keeps_its_mark_for_undo() -> Result<()> {
    let (db, request) = fixture(marked())?;
    foreshadow::delete(
        &db,
        from_value(json!({
            "projectId":"default-project", "id":"f", "baseVersion":0,
            "requestId":"delete", "sessionId":"session", "eventUid":"delete", "origin":"human"
        }))?,
    )?;
    restore_scene_revision(&db, request.clone())?;
    assert_eq!(body(&db)?, request.content);
    Ok(())
}

#[test]
fn reinserted_setup_keeps_its_old_mark() -> Result<()> {
    for moved_first in [false, true] {
        let (db, request) = fixture(marked())?;
        if moved_first {
            resolve(&db, "reanchor", "a")?;
        }
        resolve(&db, "reinsert", "a")?;
        restore_scene_revision(&db, request.clone())?;
        assert_eq!(body(&db)?, request.content);
    }
    Ok(())
}

#[test]
fn setup_recreated_after_its_deletion_keeps_its_mark() -> Result<()> {
    let (db, request) = fixture(marked())?;
    resolve(&db, "delete", "a")?;
    let version: i64 = read(&db, "SELECT version FROM foreshadows WHERE id='f'")?;
    foreshadow::setup_create_ai(
        &db,
        from_value(json!({
            "id":"a", "projectId":"default-project", "foreshadowId":"f", "baseVersion":version,
            "sceneId":"s", "fromPos":1, "toPos":4, "kind":"designated_existing", "attribution":"ai",
            "requestId":"redo", "sessionId":"session", "eventUid":"redo", "origin":"human"
        }))?,
    )?;
    restore_scene_revision(&db, request.clone())?;
    assert_eq!(body(&db)?, request.content);
    Ok(())
}

#[test]
fn discard_record_is_matched_by_foreshadow_and_escaped_setup_id() -> Result<()> {
    let id = "x/~y";
    let other = json!({"type":"foreshadowSetup","attrs":{"setupId":id,"foreshadowId":"g"}});
    let (db, request) = fixture(json!([
        text("a", json!([setup(id)])),
        text("b", json!([other]))
    ]))?;
    db.with_conn(|conn| {
        conn.execute("UPDATE foreshadow_setups SET id = ?1", [id])?;
        conn.execute_batch(
            "INSERT INTO foreshadows (id,project_id,title,created_at,updated_at)
             VALUES ('g','default-project','別の伏線',1,1)",
        )?;
        Ok(())
    })?;
    resolve(&db, "discard", id)?;
    restore_scene_revision(&db, request)?;
    assert_eq!(
        serde_json::from_str::<Value>(&body(&db)?)?,
        doc(json!([{"type":"text","text":"a"}, text("b", json!([other]))]))
    );
    Ok(())
}

#[test]
fn missing_setup_without_a_discard_record_keeps_its_mark() -> Result<()> {
    let (db, request) = fixture(json!([
        text("a", json!([setup("a")])),
        text("b", json!([setup("b")]))
    ]))?;
    db.with_conn(|conn| {
        conn.execute_batch(
            "INSERT INTO foreshadow_setups
                (id,foreshadow_id,scene_id,from_pos,to_pos,kind,is_orphan,semantic_key,created_at,updated_at)
             VALUES ('b','f','s',2,3,'designated_existing',1,'key-b',1,1)",
        )?;
        Ok(())
    })?;
    resolve(&db, "discard", "b")?;
    db.with_conn(|conn| {
        conn.execute_batch("DELETE FROM foreshadow_setups")?;
        Ok(())
    })?;
    restore_scene_revision(&db, request)?;
    assert_eq!(
        serde_json::from_str::<Value>(&body(&db)?)?,
        doc(json!([
            text("a", json!([setup("a")])),
            {"type":"text","text":"b"}
        ]))
    );
    Ok(())
}

#[test]
fn only_discarded_setup_is_removed_and_utf16_position_is_preserved() -> Result<()> {
    let kept = text("c", json!([setup("b")]));
    let (db, request) = fixture(json!([text("😀b", json!([setup("a")])), kept]))?;
    db.with_conn(|conn| {
        conn.execute_batch(
            "INSERT INTO foreshadow_setups
            (id,foreshadow_id,scene_id,from_pos,to_pos,kind,semantic_key,created_at,updated_at)
            VALUES ('b','f','s',1,2,'designated_existing','key-b',1,1)",
        )?;
        Ok(())
    })?;
    discard(&db)?;
    restore_scene_revision(&db, request)?;
    assert_eq!(
        serde_json::from_str::<Value>(&body(&db)?)?,
        doc(json!([{"type":"text","text":"😀b"}, kept]))
    );
    assert_eq!(read::<i64>(&db, "SELECT count(*) FROM foreshadow_setups WHERE id='b' AND is_orphan=0 AND from_pos=4 AND to_pos=5")?, 1);
    Ok(())
}

#[test]
fn adjoining_text_joins_without_losing_bold_or_payoff() -> Result<()> {
    let bold = json!({"type":"bold"});
    let payoff = json!({"type":"foreshadowPayoff","attrs":{"foreshadowId":"f"}});
    let remaining = json!([bold, payoff]);
    let (db, request) = fixture(json!([
        text("a", remaining.clone()),
        text("b", json!([bold, setup("a"), payoff])),
        text("c", remaining.clone())
    ]))?;
    discard(&db)?;
    restore_scene_revision(&db, request)?;
    assert_eq!(
        serde_json::from_str::<Value>(&body(&db)?)?,
        doc(json!([text("abc", remaining)]))
    );
    Ok(())
}

#[test]
fn setup_in_another_scene_or_foreshadow_and_foreign_root_keep_their_marks() -> Result<()> {
    let foreign =
        json!({"type":"foreshadowSetup","attrs":{"foreshadowId":"foreign","setupId":"missing"}});
    let (db, request) = fixture(json!([
        text("a", json!([setup("a")])),
        text("b", json!([setup("b")])),
        text("c", json!([foreign]))
    ]))?;
    db.with_conn(|conn| {
        conn.execute_batch("INSERT INTO projects (id,title) VALUES ('p2','別作品');
            INSERT INTO foreshadows (id,project_id,title,created_at,updated_at)
            VALUES ('foreign','p2','別作品の伏線',1,1), ('g','default-project','別の伏線',1,1);
            INSERT INTO tree_nodes (id,project_id,node_type,title) VALUES ('s2','default-project','scene','別の場面');
            UPDATE foreshadow_setups SET scene_id='s2' WHERE id='a';
            INSERT INTO foreshadow_setups (id,foreshadow_id,scene_id,from_pos,to_pos,kind,semantic_key,created_at,updated_at)
            VALUES ('b','g','s',2,3,'designated_existing','key-b',1,1)")?;
        Ok(())
    })?;
    restore_scene_revision(&db, request.clone())?;
    assert_eq!(body(&db)?, request.content);
    Ok(())
}

#[test]
fn lookup_errors_do_not_change_body_rows_or_safety_versions() -> Result<()> {
    for table in [
        "foreshadow_setups",
        "foreshadows",
        "narrative_change_events",
    ] {
        let (db, request) = fixture(marked())?;
        db.with_conn(|conn| {
            conn.execute_batch(&format!("ALTER TABLE {table} RENAME TO unavailable"))?;
            Ok(())
        })?;
        let error = restore_scene_revision(&db, request).expect_err(table);
        assert!(
            error
                .to_string()
                .starts_with("REVISION_CONTENT_RESTORE_SETUP_LOOKUP_FAILED"),
            "{error:#}"
        );
        db.with_conn(|conn| {
            conn.execute_batch(&format!("ALTER TABLE unavailable RENAME TO {table}"))?;
            Ok(())
        })?;
        assert_eq!(body(&db)?, OLD);
        assert_eq!(
            read::<i64>(&db, "SELECT version FROM tree_nodes WHERE id='s'")?,
            0
        );
        assert_eq!(read::<i64>(&db, "SELECT count(*) FROM foreshadow_setups WHERE id='a' AND is_orphan=1 AND from_pos=4 AND to_pos=5")?, 1);
        assert_eq!(
            read::<i64>(&db, "SELECT count(*) FROM content_versions")?,
            1
        );
    }
    Ok(())
}

#[test]
fn unreadable_discard_record_fails_the_whole_restore() -> Result<()> {
    let (db, request) = fixture(marked())?;
    discard(&db)?;
    db.with_conn(|conn| {
        conn.execute_batch(
            "PRAGMA ignore_check_constraints = ON;
             UPDATE narrative_change_events SET changed_paths_json = 'broken'
              WHERE canonical_change_event_uid = 'discard-a';
             PRAGMA ignore_check_constraints = OFF;",
        )?;
        anyhow::ensure!(conn.changes() == 1, "the discard has one record");
        Ok(())
    })?;
    let error = restore_scene_revision(&db, request).expect_err("unreadable record");
    assert!(
        error
            .to_string()
            .starts_with("REVISION_CONTENT_RESTORE_SETUP_LOOKUP_FAILED"),
        "{error:#}"
    );
    assert_eq!(body(&db)?, OLD);
    assert_eq!(
        read::<i64>(&db, "SELECT count(*) FROM content_versions")?,
        1
    );
    Ok(())
}
