//! 削除の undo で DB の行が削除前に戻ること（DR-UND-1、
//! `docs/plans/tree-undo-restore-decisions.md`）の受入れ試験。
//!
//! このファイルの最初の版は「今の挙動」の特性試験で、欠落を固定する。
//! 実装の commit で、欠落を固定した期待は反転する。

use grimodex_db::domain_writes::{
    tree_node_create, tree_node_create_wire_with_authority, tree_node_delete, tree_node_patch,
    TreeNodeCreatePayload, TreeNodeCreateWire, TreeNodeDeletePayload, TreeNodePatchPayload,
};
use grimodex_db::Database;
use rusqlite::OptionalExtension;
use serde::de::DeserializeOwned;
use serde_json::{json, Value};

const P: &str = "undo-p1";
const SESSION: &str = "undo-session";

fn de<T: DeserializeOwned>(value: Value) -> anyhow::Result<T> {
    Ok(serde_json::from_value(value)?)
}

fn new_db() -> Database {
    let db = Database::new(std::path::Path::new(":memory:")).expect("open database");
    db.migrate().expect("migrate database");
    db.with_conn(|conn| {
        conn.execute_batch(&format!(
            "INSERT INTO projects (id, title) VALUES ('{P}', 'One'), ('undo-p2', 'Two');
             INSERT INTO narrative_semantic_epochs
                 (id, project_id, epoch_number, reason, created_at)
             VALUES ('undo-epoch', '{P}', 0, 'initial', '2026-08-23T00:00:00.000Z');
             INSERT INTO chat_sessions (id, project_id, title)
               VALUES ('{SESSION}', '{P}', 'Local session');
             INSERT INTO codex_entries (id, project_id, type, name)
               VALUES ('pov-1', '{P}', 'character', 'Pov'),
                      ('place-1', '{P}', 'location', 'Place'),
                      ('foreign-codex', 'undo-p2', 'character', 'Foreign');"
        ))?;
        Ok(())
    })
    .expect("seed project");
    db
}

fn create_payload(id: &str, node_type: &str, parent: Option<&str>) -> Value {
    json!({
        "id": id, "projectId": P, "requestId": format!("create-{id}"),
        "sessionId": SESSION, "eventUid": format!("uid-create-{id}"),
        "origin": "human", "parentId": parent, "nodeType": node_type,
        "title": format!("Title {id}"), "sortOrder": "a0", "synopsis": "syn",
        "status": "draft", "sourceUri": null, "sourceMtime": null,
        "content": null
    })
}

fn create(db: &Database, payload: Value) -> anyhow::Result<Value> {
    tree_node_create(db, de::<TreeNodeCreatePayload>(payload)?)
}

fn patch(db: &Database, id: &str, req: &str, patch: Value) -> anyhow::Result<Value> {
    tree_node_patch(
        db,
        de::<TreeNodePatchPayload>(json!({
            "projectId": P, "requestId": req, "sessionId": SESSION,
            "eventUid": format!("uid-{req}"), "nodeId": id,
            "patch": patch, "baseVersion": null, "bumpVersion": false,
            "updatedAt": "2026-08-24T00:00:00.000Z", "changeEvent": null,
            "origin": "human"
        }))?,
    )
}

fn delete(db: &Database, id: &str, req: &str) -> anyhow::Result<Value> {
    tree_node_delete(
        db,
        de::<TreeNodeDeletePayload>(json!({
            "projectId": P, "requestId": req, "sessionId": SESSION,
            "eventUid": format!("uid-{req}"), "origin": "human", "nodeId": id
        }))?,
    )
}

/// undo の create の payload（今の renderer が渡す欄だけ）。
fn undo_create_payload(node: &Value, delete_receipt: &Value, req: &str) -> Value {
    json!({
        "id": node["id"], "projectId": P, "requestId": req,
        "sessionId": SESSION, "eventUid": format!("uid-{req}"),
        "origin": "undo",
        "originalTransactionId": delete_receipt["maintenanceTransactionId"],
        "undoJournalId": delete_receipt["undoJournalId"],
        "parentId": node["parentId"], "nodeType": node["nodeType"],
        "title": node["title"], "sortOrder": node["sortOrder"],
        "synopsis": node["synopsis"], "status": node["status"],
        "sourceUri": null, "sourceMtime": null,
        "content": node["content"]
    })
}

fn row(db: &Database, id: &str) -> Option<serde_json::Map<String, Value>> {
    db.with_conn(|conn| {
        Ok(conn
            .query_row(
                "SELECT json_object(
                   'parentId', parent_id, 'intent', intent,
                   'storyTimeOrder', story_time_order, 'storyTimeLabel', story_time_label,
                   'povCharacterId', pov_character_id, 'locationId', location_id,
                   'chronicleStartTime', chronicle_start_time,
                   'chronicleStartMinute', chronicle_start_minute,
                   'chronicleStartGranularity', chronicle_start_granularity,
                   'chronicleEndTime', chronicle_end_time,
                   'chronicleEndMinute', chronicle_end_minute,
                   'chronicleEndGranularity', chronicle_end_granularity,
                   'chroniclePrecision', chronicle_precision,
                   'content', content, 'unplacedBeatsDoc', unplaced_beats_doc,
                   'unplacedBeatPreview', unplaced_beat_preview,
                   'placedBeatPreview', placed_beat_preview,
                   'sourceUri', source_uri, 'sourceMtime', source_mtime,
                   'contextMode', context_mode, 'aliases', aliases,
                   'excludedAliases', excluded_aliases,
                   'createdAt', created_at, 'version', version)
                   FROM tree_nodes WHERE id = ?1",
                [id],
                |r| r.get::<_, String>(0),
            )
            .optional()?)
    })
    .expect("row")
    .map(|s| {
        serde_json::from_str::<Value>(&s)
            .expect("json")
            .as_object()
            .cloned()
            .expect("object")
    })
}

fn payload_hash(db: &Database, domain: &str, request_id: &str) -> String {
    db.with_conn(|conn| {
        Ok(conn.query_row(
            "SELECT payload_hash FROM idempotency_requests
              WHERE domain = ?1 AND request_id = ?2",
            [domain, request_id],
            |r| r.get::<_, String>(0),
        )?)
    })
    .expect("payload hash")
}

/// `restoreState` を持たない通常の create の fingerprint は変えない。
/// 欄を足すとき `skip_serializing_if` を落とすと、この値が変わる。
#[test]
fn plain_create_fingerprint_is_pinned() {
    let db = new_db();
    create(&db, create_payload("fp-scene", "scene", None)).expect("create");
    assert_eq!(
        payload_hash(&db, "tree_node_create", "create-fp-scene"),
        "68f8fa140cad30068231bdbd2d6d7f7ef3602d1e3e3dff6c7c45f0481cd45dc7"
    );
}

/// 今の undo（renderer が渡す欄だけ）で欠落する欄を実 DB で固定する。
/// 実装後、この欠落の期待は「戻る」に反転する。
#[test]
fn current_undo_of_a_scene_drops_non_create_columns() {
    let db = new_db();
    create(&db, create_payload("scene-a", "scene", None)).expect("create");
    patch(
        &db,
        "scene-a",
        "patch-a",
        json!({
            "intent": "goal", "storyTimeOrder": "b3", "storyTimeLabel": "夜",
            "povCharacterId": "pov-1", "locationId": "place-1",
            "unplacedBeatsDoc": "[{\"id\":\"b1\"}]",
            "unplacedBeatPreview": "beat", "placedBeatPreview": "[\"p\"]",
            "sourceUri": "external-root://r/a.md", "sourceMtime": "2026-01-01T00:00:00Z",
            "chronicleStartTime": 100, "chronicleStartGranularity": "day",
            "chroniclePrecision": "approx"
        }),
    )
    .expect("patch");
    let before = row(&db, "scene-a").expect("row");
    assert_eq!(before["storyTimeOrder"], json!("b3"));
    let receipt = delete(&db, "scene-a", "delete-a").expect("delete");
    assert!(row(&db, "scene-a").is_none());
    let node = json!({
        "id": "scene-a", "parentId": null, "nodeType": "scene",
        "title": "Title scene-a", "sortOrder": "a0", "synopsis": "syn",
        "status": "draft", "content": "{\"type\":\"doc\"}"
    });
    create(&db, undo_create_payload(&node, &receipt, "undo-a")).expect("undo create");
    let after = row(&db, "scene-a").expect("restored row");
    for key in [
        "intent",
        "storyTimeOrder",
        "storyTimeLabel",
        "povCharacterId",
        "locationId",
        "unplacedBeatPreview",
        "placedBeatPreview",
        "sourceUri",
        "sourceMtime",
        "contextMode",
    ] {
        assert!(after[key].is_null(), "{key} is dropped by today's undo");
    }
    assert_eq!(after["aliases"], json!("[]"));
    assert_eq!(after["excludedAliases"], json!("[]"));
    assert_eq!(after["unplacedBeatsDoc"], json!("[]"));
    assert_eq!(after["chronicleStartGranularity"], json!("none"));
    assert_eq!(after["chroniclePrecision"], json!("exact"));
    assert_eq!(after["content"], json!("{\"type\":\"doc\"}"));
    assert_ne!(after["createdAt"], before["createdAt"]);
}

/// folder と子の undo：子の create は、journal（delete の記録）に含まれる id なので通る
/// （反証 P1-1 の不具合。DR-UND-2 で直した。以前は
/// `tree replay target does not match the named Undo Journal` で拒まれていた）。
#[test]
fn undo_of_a_folder_subtree_child_is_bound_to_the_delete_record() {
    let db = new_db();
    create(&db, create_payload("folder-a", "folder", None)).expect("create folder");
    create(&db, create_payload("child-a", "scene", Some("folder-a"))).expect("create child");
    let receipt = delete(&db, "folder-a", "delete-folder").expect("delete folder");
    let folder = json!({
        "id": "folder-a", "parentId": null, "nodeType": "folder",
        "title": "Title folder-a", "sortOrder": "a0", "synopsis": "syn",
        "status": "draft", "content": null
    });
    let child = json!({
        "id": "child-a", "parentId": "folder-a", "nodeType": "scene",
        "title": "Title child-a", "sortOrder": "a0", "synopsis": "syn",
        "status": "draft", "content": null
    });
    create(&db, undo_create_payload(&folder, &receipt, "undo-folder")).expect("undo folder");
    create(&db, undo_create_payload(&child, &receipt, "undo-child")).expect("undo child");
    assert_eq!(
        row(&db, "child-a").expect("child is back")["parentId"],
        json!("folder-a")
    );
}

// ---------------------------------------------------------------------------
// DR-UND-1: restoreState
// ---------------------------------------------------------------------------

const PLAIN_FINGERPRINT: &str = "68f8fa140cad30068231bdbd2d6d7f7ef3602d1e3e3dff6c7c45f0481cd45dc7";

fn create_wire(db: &Database, payload: Value) -> anyhow::Result<Value> {
    tree_node_create_wire_with_authority(db, de::<TreeNodeCreateWire>(payload)?, None)
}

fn with_restore_state(mut payload: Value, restore_state: Value) -> Value {
    payload["restoreState"] = restore_state;
    payload
}

/// 全欄を埋めた scene を作って削除し、削除前の行（DB から読んだもの）を返す。
fn seeded_scene(db: &Database, id: &str) -> (serde_json::Map<String, Value>, Value) {
    create(db, create_payload(id, "scene", None)).expect("create");
    patch(
        db,
        id,
        &format!("patch-{id}"),
        json!({
            "intent": "goal", "storyTimeOrder": "b3", "storyTimeLabel": "夜",
            "povCharacterId": "pov-1", "locationId": "place-1",
            "unplacedBeatsDoc": "[{\"id\":\"b1\"}]",
            "unplacedBeatPreview": "beat", "placedBeatPreview": "[\"p\"]",
            "sourceUri": "external-root://r/a.md", "sourceMtime": "2026-01-01T00:00:00Z",
            "content": "{\"type\":\"doc\"}",
            "chronicleStartTime": 100, "chronicleStartMinute": 540,
            "chronicleStartGranularity": "time", "chronicleEndTime": 101,
            "chronicleEndGranularity": "day", "chroniclePrecision": "approx"
        }),
    )
    .expect("patch");
    let before = row(db, id).expect("row");
    let receipt = delete(db, id, &format!("delete-{id}")).expect("delete");
    (before, receipt)
}

fn restore_state_of(before: &serde_json::Map<String, Value>) -> Value {
    let mut state = serde_json::Map::new();
    for key in [
        "intent",
        "storyTimeOrder",
        "storyTimeLabel",
        "povCharacterId",
        "locationId",
        "contextMode",
        "aliases",
        "excludedAliases",
        "unplacedBeatsDoc",
        "unplacedBeatPreview",
        "placedBeatPreview",
        "createdAt",
        "chronicleStartTime",
        "chronicleStartMinute",
        "chronicleStartGranularity",
        "chronicleEndTime",
        "chronicleEndMinute",
        "chronicleEndGranularity",
        "chroniclePrecision",
    ] {
        if !before[key].is_null() {
            state.insert(key.to_string(), before[key].clone());
        }
    }
    Value::Object(state)
}

fn undo_payload_with_state(
    id: &str,
    node_type: &str,
    before: &serde_json::Map<String, Value>,
    receipt: &Value,
    req: &str,
) -> Value {
    let node = json!({
        "id": id, "parentId": before["parentId"], "nodeType": node_type,
        "title": format!("Title {id}"), "sortOrder": "a0", "synopsis": "syn",
        "status": "draft", "content": before["content"]
    });
    let mut payload = undo_create_payload(&node, receipt, req);
    payload["sourceUri"] = before["sourceUri"].clone();
    payload["sourceMtime"] = before["sourceMtime"].clone();
    with_restore_state(payload, restore_state_of(before))
}

fn count(db: &Database, sql: &str) -> i64 {
    db.with_conn(|conn| Ok(conn.query_row(sql, [], |r| r.get::<_, i64>(0))?))
        .expect("count")
}

#[test]
fn wire_without_restore_state_keeps_the_plain_fingerprint() {
    let db = new_db();
    create_wire(&db, create_payload("fp-scene", "scene", None)).expect("create");
    assert_eq!(
        payload_hash(&db, "tree_node_create", "create-fp-scene"),
        PLAIN_FINGERPRINT
    );
}

fn assert_recreated(before: &serde_json::Map<String, Value>, after: &serde_json::Map<String, Value>) {
    assert!(after["version"].as_i64().unwrap() > before["version"].as_i64().unwrap());
    let mut expected = before.clone();
    expected.insert("version".into(), after["version"].clone());
    assert_eq!(*after, expected);
}

#[test]
fn undo_with_restore_state_returns_a_scene_row_to_its_state_before_the_delete() {
    let db = new_db();
    let (before, receipt) = seeded_scene(&db, "scene-r");
    let journal_before = count(&db, "SELECT COUNT(*) FROM undo_journal");
    let response = create_wire(
        &db,
        undo_payload_with_state("scene-r", "scene", &before, &receipt, "undo-r"),
    )
    .expect("undo create");
    let after = row(&db, "scene-r").expect("restored row");
    // version と updated_at 以外（createdAt を含む）が削除前と同じ。
    assert_recreated(&before, &after);
    assert_eq!(response["version"], after["version"]);
    for (key, expected) in [
        ("intent", json!("goal")),
        ("storyTimeOrder", json!("b3")),
        ("povCharacterId", json!("pov-1")),
        ("unplacedBeatsDoc", json!("[{\"id\":\"b1\"}]")),
        ("sourceUri", json!("external-root://r/a.md")),
    ] {
        assert_eq!(response[key], expected, "response {key}");
    }
    // 年表の 7 列も 1 組で戻る。
    for (key, expected) in [
        ("chronicleStartTime", json!(100)),
        ("chronicleStartMinute", json!(540)),
        ("chronicleStartGranularity", json!("time")),
        ("chronicleEndTime", json!(101)),
        ("chronicleEndGranularity", json!("day")),
        ("chroniclePrecision", json!("approx")),
    ] {
        assert_eq!(response[key], expected, "response {key}");
        assert_eq!(after[key], expected, "row {key}");
    }
    assert!(after["chronicleEndMinute"].is_null());
    // 復元した scene にも Scope の束縛が従来どおり作られる。
    assert_eq!(
        count(
            &db,
            "SELECT COUNT(*) FROM narrative_scene_scope_bindings WHERE scene_id = 'scene-r'"
        ),
        1
    );
    // undo の create は journal を増やさない（削除の 1 件のまま）。
    assert_eq!(
        count(&db, "SELECT COUNT(*) FROM undo_journal"),
        journal_before
    );
    // FTS は 1 行（title・content を UPDATE が触らない）。
    assert_eq!(count(&db, "SELECT COUNT(*) FROM tree_nodes_fts"), 1);
}

#[test]
fn undo_with_restore_state_returns_a_note_with_its_ai_context_settings() {
    let db = new_db();
    create(&db, create_payload("note-r", "note", None)).expect("create");
    patch(
        &db,
        "note-r",
        "patch-note",
        json!({
            "contextMode": "hidden", "aliases": "[\"a\",\"b\"]",
            "excludedAliases": "[\"c\"]", "content": "{\"type\":\"doc\",\"n\":1}"
        }),
    )
    .expect("patch note");
    let before = row(&db, "note-r").expect("row");
    let receipt = delete(&db, "note-r", "delete-note").expect("delete");
    create_wire(
        &db,
        undo_payload_with_state("note-r", "note", &before, &receipt, "undo-note"),
    )
    .expect("undo note");
    let after = row(&db, "note-r").expect("restored");
    assert_recreated(&before, &after);
    assert_eq!(after["contextMode"], json!("hidden"));
    assert_eq!(after["aliases"], json!("[\"a\",\"b\"]"));
}

#[test]
fn undo_with_restore_state_returns_a_folder() {
    let db = new_db();
    create(&db, create_payload("folder-r", "folder", None)).expect("create");
    patch(
        &db,
        "folder-r",
        "patch-f",
        json!({ "intent": "i", "storyTimeLabel": "L" }),
    )
    .expect("patch");
    let before = row(&db, "folder-r").expect("row");
    let receipt = delete(&db, "folder-r", "delete-f").expect("delete");
    create_wire(
        &db,
        undo_payload_with_state("folder-r", "folder", &before, &receipt, "undo-f"),
    )
    .expect("undo folder");
    assert_recreated(&before, &row(&db, "folder-r").unwrap());
}

#[test]
fn restore_state_is_refused_for_every_origin_except_undo() {
    let db = new_db();
    for (origin, extra) in [
        ("human", json!({})),
        ("import", json!({})),
        ("restore", json!({})),
        ("migration", json!({})),
        (
            "redo",
            json!({ "originalTransactionId": "t", "undoJournalId": "j" }),
        ),
    ] {
        let mut payload = create_payload(&format!("gate-{origin}"), "scene", None);
        payload["origin"] = json!(origin);
        payload["requestId"] = json!(format!("gate-req-{origin}"));
        for (k, v) in extra.as_object().unwrap() {
            payload[k] = v.clone();
        }
        let error = create_wire(&db, with_restore_state(payload, json!({ "intent": "x" })))
            .expect_err("restoreState must be refused");
        assert!(
            error
                .to_string()
                .contains("restoreState is only accepted for undo"),
            "{origin}: {error}"
        );
        assert!(row(&db, &format!("gate-{origin}")).is_none());
    }
    assert_eq!(
        count(
            &db,
            "SELECT COUNT(*) FROM idempotency_requests WHERE domain = 'tree_node_create'"
        ),
        0
    );
}

#[test]
fn restore_state_rejects_unknown_incomplete_and_mistyped_keys() {
    let db = new_db();
    let (before, receipt) = seeded_scene(&db, "scene-bad");
    let base = undo_payload_with_state("scene-bad", "scene", &before, &receipt, "undo-bad");
    let cases: Vec<(&str, Value, &str)> = vec![
        (
            "unknown key",
            json!({ "bogus": "x" }),
            "unknown field `bogus`",
        ),
        // 年表の 7 列は 1 組：片方だけ・形違いの組は拒む（範囲の整合は見ない。下の忠実な復元の試験）。
        (
            "chronicle key alone",
            json!({ "chronicleStartTime": 5 }),
            "one group",
        ),
        (
            "chronicle without precision",
            json!({ "chronicleStartGranularity": "none", "chronicleEndGranularity": "none" }),
            "one group",
        ),
        (
            "chronicle day as string",
            json!({ "chronicleStartTime": "5" }),
            "invalid type",
        ),
        (
            "chronicle fractional day",
            json!({ "chronicleStartTime": 1.5 }),
            "invalid type",
        ),
        (
            "chronicle unsafe day",
            json!({
                "chronicleStartTime": 9007199254740992_i64,
                "chronicleStartGranularity": "day",
                "chronicleEndGranularity": "none",
                "chroniclePrecision": "exact"
            }),
            "safe integer",
        ),
        (
            "chronicle bad granularity",
            json!({
                "chronicleStartGranularity": "century",
                "chronicleEndGranularity": "none",
                "chroniclePrecision": "exact"
            }),
            "granularity",
        ),
        (
            "chronicle bad precision",
            json!({
                "chronicleStartGranularity": "none",
                "chronicleEndGranularity": "none",
                "chroniclePrecision": "roughly"
            }),
            "chroniclePrecision",
        ),
        (
            "archivedAt",
            json!({ "archivedAt": "2026-01-01T00:00:00Z" }),
            "unknown field `archivedAt`",
        ),
        (
            "version",
            json!({ "version": 3 }),
            "unknown field `version`",
        ),
        ("string as number", json!({ "intent": 5 }), "invalid type"),
        (
            "number as string",
            json!({ "storyTimeOrder": 7 }),
            "invalid type",
        ),
        (
            "bad contextMode",
            json!({ "contextMode": "weird" }),
            "restoreState.contextMode",
        ),
        (
            "aliases not json",
            json!({ "aliases": "not json" }),
            "restoreState.aliases",
        ),
        (
            "aliases not strings",
            json!({ "aliases": "[1]" }),
            "restoreState.aliases",
        ),
        (
            "beats not array",
            json!({ "unplacedBeatsDoc": "{}" }),
            "restoreState.unplacedBeatsDoc",
        ),
        (
            "bad createdAt",
            json!({ "createdAt": "yesterday" }),
            "restoreState.createdAt",
        ),
        (
            "createdAt naive T form",
            json!({ "createdAt": "2026-01-01T00:00:00" }),
            "restoreState.createdAt",
        ),
    ];
    for (name, state, needle) in cases {
        let error = create_wire(&db, with_restore_state(base.clone(), state)).expect_err(name);
        assert!(error.to_string().contains(needle), "{name}: {error}");
        assert!(row(&db, "scene-bad").is_none(), "{name} left a row behind");
    }
    assert_eq!(
        count(
            &db,
            "SELECT COUNT(*) FROM idempotency_requests WHERE request_id = 'undo-bad'"
        ),
        0
    );
}

#[test]
fn restore_state_codex_references_are_nulled_when_gone_and_refused_across_projects() {
    let db = new_db();
    let (before, receipt) = seeded_scene(&db, "scene-ref");
    // undo の間に Codex を消した：NULL に倒して成功する。
    db.with_conn(|conn| {
        conn.execute("DELETE FROM codex_entries WHERE id = 'pov-1'", [])?;
        Ok(())
    })
    .expect("delete codex");
    let response = create_wire(
        &db,
        undo_payload_with_state("scene-ref", "scene", &before, &receipt, "undo-ref"),
    )
    .expect("undo with a vanished reference");
    let after = row(&db, "scene-ref").expect("row");
    assert!(after["povCharacterId"].is_null());
    assert!(response["povCharacterId"].is_null());
    assert_eq!(after["locationId"], json!("place-1"));

    // 別 project の Codex は拒み、行も receipt も残さない（同じ transaction）。
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO codex_entries (id, project_id, type, name) VALUES ('pov-1', 'undo-p1', 'character', 'Pov')",
            [],
        )?;
        Ok(())
    })
    .expect("recreate codex");
    let (before2, receipt2) = seeded_scene(&db, "scene-ref2");
    let mut payload =
        undo_payload_with_state("scene-ref2", "scene", &before2, &receipt2, "undo-ref2");
    payload["restoreState"]["locationId"] = json!("foreign-codex");
    let error = create_wire(&db, payload).expect_err("another project's entry");
    assert!(
        error.to_string().contains("restoreState.locationId"),
        "{error}"
    );
    assert!(row(&db, "scene-ref2").is_none());
    assert_eq!(
        count(
            &db,
            "SELECT COUNT(*) FROM idempotency_requests WHERE request_id = 'undo-ref2'"
        ),
        0
    );
    assert_eq!(
        count(
            &db,
            "SELECT COUNT(*) FROM narrative_scene_scope_bindings WHERE scene_id = 'scene-ref2'"
        ),
        0
    );
}

#[test]
fn restore_state_requests_replay_by_request_id_and_conflict_on_a_different_state() {
    let db = new_db();
    let (before, receipt) = seeded_scene(&db, "scene-idem");
    let payload = undo_payload_with_state("scene-idem", "scene", &before, &receipt, "undo-idem");
    let first = create_wire(&db, payload.clone()).expect("first");
    let second = create_wire(&db, payload.clone()).expect("same payload replays");
    assert_eq!(first, second);
    let mut changed = payload;
    changed["restoreState"]["intent"] = json!("another goal");
    let error = create_wire(&db, changed).expect_err("different restoreState");
    assert!(
        error
            .to_string()
            .contains("TREE_NODE_CREATE_REQUEST_CONFLICT"),
        "{error}"
    );
}

#[test]
fn restore_state_does_not_roll_back_updated_at_or_version() {
    let db = new_db();
    let (before, receipt) = seeded_scene(&db, "scene-tok");
    create_wire(
        &db,
        undo_payload_with_state("scene-tok", "scene", &before, &receipt, "undo-tok"),
    )
    .expect("undo");
    // updated_at は削除前の値（patch の 2026-08-24）に戻らず、作り直した時刻になる。
    let updated_at: String = db
        .with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT updated_at FROM tree_nodes WHERE id = 'scene-tok'",
                [],
                |r| r.get(0),
            )?)
        })
        .expect("updated_at");
    assert_ne!(updated_at, "2026-08-24T00:00:00.000Z");
    assert!(updated_at.as_str() > "2026-08-24T00:00:00.000Z");
}

fn chronicle_row(db: &Database, id: &str) -> Value {
    let row = row(db, id).expect("row");
    json!([
        row["chronicleStartTime"],
        row["chronicleStartMinute"],
        row["chronicleStartGranularity"],
        row["chronicleEndTime"],
        row["chronicleEndMinute"],
        row["chronicleEndGranularity"],
        row["chroniclePrecision"]
    ])
}

/// `tree_node_patch`（検査なし）や、制約の前から DB にある行も、undo は忠実に戻す
/// （形の検査だけ。厳密な persistence matrix も範囲の整合も求めない）。
#[test]
fn restore_state_puts_back_a_chronicle_range_the_strict_matrix_would_refuse() {
    let db = new_db();
    create(&db, create_payload("scene-legacy", "scene", None)).expect("create");
    // none に day が付いた非 canonical な組と、粗い粒度に付いた minute。
    patch(
        &db,
        "scene-legacy",
        "patch-legacy",
        json!({
            "chronicleStartTime": 50, "chronicleStartMinute": 30,
            "chronicleStartGranularity": "day",
            "chronicleEndTime": 50, "chronicleEndGranularity": "none",
            "chroniclePrecision": "unknown"
        }),
    )
    .expect("patch");
    let before = row(&db, "scene-legacy").expect("row");
    let before_chronicle = chronicle_row(&db, "scene-legacy");
    let receipt = delete(&db, "scene-legacy", "delete-legacy").expect("delete");
    create_wire(
        &db,
        undo_payload_with_state("scene-legacy", "scene", &before, &receipt, "undo-legacy"),
    )
    .expect("a range that existed comes back");
    assert_eq!(chronicle_row(&db, "scene-legacy"), before_chronicle);
}

/// 日付の整合は行の中だけで決まる：削除と undo の間に他の場面が変わっても、
/// 戻す値は変わらず、他の場面の行にも触れない。
#[test]
fn restore_state_chronicle_does_not_depend_on_other_scenes() {
    let db = new_db();
    let (before, receipt) = seeded_scene(&db, "scene-solo");
    create(&db, create_payload("scene-other", "scene", None)).expect("other scene");
    patch(
        &db,
        "scene-other",
        "patch-other",
        json!({
            "chronicleStartTime": 1, "chronicleStartGranularity": "day",
            "chronicleEndGranularity": "none", "chroniclePrecision": "exact"
        }),
    )
    .expect("patch other");
    let other_before = chronicle_row(&db, "scene-other");
    create_wire(
        &db,
        undo_payload_with_state("scene-solo", "scene", &before, &receipt, "undo-solo"),
    )
    .expect("undo");
    assert_eq!(chronicle_row(&db, "scene-solo")[0], json!(100));
    assert_eq!(chronicle_row(&db, "scene-other"), other_before);
}

/// `"restoreState": null` is "absent" to Rust (an `Option`), so it is a plain
/// create. Main and the browser mock refuse it first (a non-object
/// `restoreState`), so production never reaches Rust with it.
#[test]
fn a_null_restore_state_is_a_plain_create_in_rust() {
    let db = new_db();
    let (before, receipt) = seeded_scene(&db, "scene-null");
    let mut payload =
        undo_payload_with_state("scene-null", "scene", &before, &receipt, "undo-null");
    payload["restoreState"] = Value::Null;
    create_wire(&db, payload).expect("null restoreState is absent");
    let after = row(&db, "scene-null").expect("row");
    assert!(after["intent"].is_null(), "nothing was restored");
}

/// 範囲の不整合（end が start より前、`time` で day か minute が無い、範囲外の minute）は
/// 拒まずに書き戻す：`tree_node_patch` は検査なしでこれらを書けるので、そういう行の undo が
/// subtree の途中で止まってはならない（形の検査は残る）。
#[test]
fn restore_state_puts_back_an_inconsistent_legacy_range_faithfully() {
    let cases: [(&str, Value); 4] = [
        (
            "end before start",
            json!({
                "chronicleStartTime": 10, "chronicleStartGranularity": "day",
                "chronicleEndTime": 9, "chronicleEndGranularity": "day",
                "chroniclePrecision": "exact"
            }),
        ),
        (
            "time without a minute",
            json!({
                "chronicleStartTime": 5, "chronicleStartGranularity": "time",
                "chronicleEndGranularity": "none", "chroniclePrecision": "exact"
            }),
        ),
        (
            "time without a day",
            json!({
                "chronicleStartMinute": 30, "chronicleStartGranularity": "time",
                "chronicleEndGranularity": "none", "chroniclePrecision": "approx"
            }),
        ),
        (
            "minute out of range",
            json!({
                "chronicleStartTime": 5, "chronicleStartMinute": 1440,
                "chronicleStartGranularity": "time",
                "chronicleEndGranularity": "none", "chroniclePrecision": "exact"
            }),
        ),
    ];
    for (index, (name, range)) in cases.into_iter().enumerate() {
        let db = new_db();
        let id = format!("scene-incons-{index}");
        create(&db, create_payload(&id, "scene", None)).expect("create");
        patch(&db, &id, &format!("patch-incons-{index}"), range)
            .expect("tree_node_patch writes it unchecked");
        let before = row(&db, &id).expect("row");
        let before_chronicle = chronicle_row(&db, &id);
        let receipt = delete(&db, &id, &format!("delete-incons-{index}")).expect("delete");
        create_wire(
            &db,
            undo_payload_with_state(
                &id,
                "scene",
                &before,
                &receipt,
                &format!("undo-incons-{index}"),
            ),
        )
        .unwrap_or_else(|error| panic!("{name}: the undo must succeed: {error}"));
        assert_eq!(chronicle_row(&db, &id), before_chronicle, "{name}");
        assert_recreated(&before, &row(&db, &id).unwrap());
    }
}

// ---------------------------------------------------------------------------
// DR-UND-2: 中身のある folder の undo。journal の束縛は「delete の記録
// （`before_json.nodes`）に含まれる id」までで、それ以外は拒む。
//
// この節の拒否の試験は、束縛を緩める前（`entity_id == node_id` だけ）でも後でも
// 同じ結果になる。緩和が広がりすぎたとき（記録の外・別の journal・別 project・壊れた記録・
// Redo／delete／patch）に落ちることを、変異試験で確かめる。
// ---------------------------------------------------------------------------

const BINDING: &str = "tree replay target does not match the named Undo Journal";

type Before = std::collections::BTreeMap<String, serde_json::Map<String, Value>>;

/// 1 つの delete で消える subtree（親が先）。`(id, nodeType, parentId)`。
const TREE_NODES: [(&str, &str, Option<&str>); 5] = [
    ("folder-a", "folder", None),
    ("scene-a1", "scene", Some("folder-a")),
    ("folder-b", "folder", Some("folder-a")),
    ("scene-b1", "scene", Some("folder-b")),
    ("note-b2", "note", Some("folder-b")),
];

struct Tree {
    db: Database,
    receipt: Value,
    before: Before,
}

/// `nodes` の各 node を作り、欄を埋め、root を delete する。
fn seed_tree(db: &Database, nodes: &[(&str, &str, Option<&str>)]) -> (Before, Value) {
    for (id, kind, parent) in nodes {
        create(db, create_payload(id, kind, *parent)).expect("create tree node");
    }
    for (id, kind, _) in nodes {
        let fields = match *kind {
            "scene" => json!({
                "intent": format!("intent-{id}"), "storyTimeOrder": "b3",
                "povCharacterId": "pov-1",
                "content": format!("{{\"type\":\"doc\",\"of\":\"{id}\"}}"),
                "chronicleStartTime": 7, "chronicleStartGranularity": "day",
                "chroniclePrecision": "approx"
            }),
            "note" => json!({
                "contextMode": "hidden", "aliases": "[\"n\"]",
                "content": format!("{{\"type\":\"doc\",\"of\":\"{id}\"}}")
            }),
            _ => json!({ "intent": format!("intent-{id}") }),
        };
        patch(db, id, &format!("patch-{id}"), fields).expect("patch tree node");
    }
    let before = nodes
        .iter()
        .map(|(id, _, _)| (id.to_string(), row(db, id).expect("row before delete")))
        .collect::<Before>();
    let receipt = delete(db, nodes[0].0, &format!("delete-{}", nodes[0].0)).expect("delete root");
    (before, receipt)
}

fn build_tree() -> Tree {
    let db = new_db();
    let (before, receipt) = seed_tree(&db, &TREE_NODES);
    Tree {
        db,
        receipt,
        before,
    }
}

fn kind_of(id: &str) -> &'static str {
    TREE_NODES
        .iter()
        .find(|(candidate, _, _)| *candidate == id)
        .map(|(_, kind, _)| *kind)
        .expect("known node")
}

/// 実際の renderer と同じ形：削除前の行の列を `restoreState` に入れた undo の create。
fn undo_node(tree: &Tree, id: &str, req: &str) -> Value {
    undo_payload_with_state(id, kind_of(id), &tree.before[id], &tree.receipt, req)
}

fn row_counts(db: &Database) -> (i64, i64, i64) {
    (
        count(db, "SELECT COUNT(*) FROM tree_nodes"),
        count(db, "SELECT COUNT(*) FROM narrative_change_transactions"),
        count(db, "SELECT COUNT(*) FROM narrative_change_events"),
    )
}

/// 拒まれ、行も feed も増えないこと。
fn assert_refused(db: &Database, payload: Value, message: &str, label: &str) {
    let before = row_counts(db);
    let error = create_wire(db, payload).expect_err(label);
    assert!(error.to_string().contains(message), "{label}: {error}");
    assert_eq!(row_counts(db), before, "{label}: nothing is written");
}

fn journal_id(receipt: &Value) -> String {
    receipt["undoJournalId"]
        .as_str()
        .expect("journal id")
        .to_string()
}

fn journal_record(db: &Database, receipt: &Value) -> Value {
    let text: String = db
        .with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT before_json FROM undo_journal WHERE id = ?1",
                [journal_id(receipt)],
                |r| r.get(0),
            )?)
        })
        .expect("journal before_json");
    serde_json::from_str(&text).expect("journal json")
}

/// 実際の journal の行を直接書き換えて、壊れた記録・偽の記録を作る（lineage は有効なまま）。
fn forge_record(db: &Database, receipt: &Value, before_json: Option<&str>) {
    db.with_conn(|conn| {
        conn.execute(
            "UPDATE undo_journal SET before_json = ?1 WHERE id = ?2",
            rusqlite::params![before_json, journal_id(receipt)],
        )?;
        Ok(())
    })
    .expect("forge before_json");
}

fn forge_op_kind(db: &Database, receipt: &Value, op_kind: &str) {
    db.with_conn(|conn| {
        conn.execute(
            "UPDATE undo_journal SET op_kind = ?1 WHERE id = ?2",
            rusqlite::params![op_kind, journal_id(receipt)],
        )?;
        Ok(())
    })
    .expect("forge op_kind");
}

fn replay_delete(
    db: &Database,
    id: &str,
    origin: &str,
    receipt: &Value,
    req: &str,
) -> anyhow::Result<Value> {
    tree_node_delete(
        db,
        de::<TreeNodeDeletePayload>(json!({
            "projectId": P, "requestId": req, "sessionId": SESSION,
            "eventUid": format!("uid-{req}"), "origin": origin, "nodeId": id,
            "originalTransactionId": receipt["maintenanceTransactionId"],
            "undoJournalId": receipt["undoJournalId"]
        }))?,
    )
}

#[test]
fn recreate_on_create_redo_advances_both_scene_versions() -> anyhow::Result<()> {
    let db = new_db();
    let payload = create_payload("scene", "scene", None);
    let created = create(&db, payload.clone())?;
    let receipt = &created["__writeReceipt"];
    let binding = || count(&db, "SELECT version FROM narrative_scene_scope_bindings WHERE scene_id='scene'");
    assert_eq!(created["version"], 0);
    assert_eq!(binding(), 1);
    let mut previous = (0, 1);
    for i in 0..2 {
        replay_delete(&db, "scene", "undo", receipt, &format!("undo-{i}"))?;
        let mut redo = payload.clone();
        redo["requestId"] = json!(format!("redo-{i}"));
        redo["eventUid"] = json!(format!("uid-redo-{i}"));
        redo["origin"] = json!("redo");
        redo["originalTransactionId"] = receipt["maintenanceTransactionId"].clone();
        redo["undoJournalId"] = receipt["undoJournalId"].clone();
        let written = create(&db, redo)?["version"].as_i64().unwrap();
        assert!(written > previous.0);
        assert!(binding() > previous.1);
        previous = (written, binding());
    }
    Ok(())
}

fn replay_patch(
    db: &Database,
    id: &str,
    origin: &str,
    receipt: &Value,
    req: &str,
) -> anyhow::Result<Value> {
    tree_node_patch(
        db,
        de::<TreeNodePatchPayload>(json!({
            "projectId": P, "requestId": req, "sessionId": SESSION,
            "eventUid": format!("uid-{req}"), "nodeId": id,
            "patch": { "intent": "replayed" }, "baseVersion": null, "bumpVersion": false,
            "updatedAt": "2026-08-25T00:00:00.000Z", "changeEvent": null,
            "origin": origin,
            "originalTransactionId": receipt["maintenanceTransactionId"],
            "undoJournalId": receipt["undoJournalId"]
        }))?,
    )
}

#[test]
fn a_scene_update_replays_after_its_delete_is_undone() -> anyhow::Result<()> {
    let db = new_db();
    let mut node = create_payload("scene", "scene", None);
    create(&db, node.clone())?;
    let current = || {
        db.with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT title, version FROM tree_nodes WHERE id = 'scene'",
                [],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)),
            )?)
        })
        .expect("scene row")
    };
    let write = |req: &str, origin: &str, title: &str, replayed: Option<&Value>| {
        let mut payload = json!({
            "projectId": P, "requestId": req, "sessionId": SESSION,
            "eventUid": format!("uid-{req}"), "nodeId": "scene",
            "patch": { "title": title }, "baseVersion": null, "bumpVersion": false,
            "updatedAt": "2026-08-25T00:00:00.000Z", "changeEvent": null,
            "origin": origin
        });
        if let Some(receipt) = replayed {
            payload["originalTransactionId"] = receipt["maintenanceTransactionId"].clone();
            payload["undoJournalId"] = receipt["undoJournalId"].clone();
        }
        tree_node_patch(&db, de::<TreeNodePatchPayload>(payload)?)
    };
    let updated = write("update", "human", "Renamed", None)?;
    let receipt = &updated["__writeReceipt"];
    let before_delete = current().1;
    let deleted = delete(&db, "scene", "delete")?;
    node["title"] = json!("Renamed");
    create(&db, undo_create_payload(&node, &deleted, "undo-delete"))?;
    let mut previous = current();
    assert_eq!(previous.0, "Renamed");
    assert!(previous.1 > before_delete);
    for (req, origin, title) in [
        ("undo-update", "undo", "Title scene"),
        ("redo-update", "redo", "Renamed"),
    ] {
        write(req, origin, title, Some(receipt))?;
        let written = current();
        assert_eq!(written, (title.to_string(), previous.1));
        previous = written;
    }
    Ok(())
}

/// 記録にある id と同じ id の生きた node（削除の後に人が作り直したもの）。
fn live_node(db: &Database, id: &str) {
    let mut payload = create_payload(id, "scene", None);
    payload["requestId"] = json!(format!("live-{id}"));
    payload["eventUid"] = json!(format!("uid-live-{id}"));
    create(db, payload).expect("a live node of that id");
}

/// T2a：記録に無い id（未使用の id・別の経路で作って消した id）は、journal が有効でも作れない。
#[test]
fn a_replay_journal_does_not_create_an_id_that_it_did_not_record() {
    let tree = build_tree();
    let mut ghost = undo_node(&tree, "scene-a1", "undo-ghost");
    ghost["id"] = json!("ghost-1");
    ghost["parentId"] = Value::Null;
    assert_refused(&tree.db, ghost, BINDING, "unused id");
    assert!(row(&tree.db, "ghost-1").is_none());

    // 別の場所で作って消した id も、この journal の記録には無い。
    create(&tree.db, create_payload("other-1", "scene", None)).expect("create other");
    delete(&tree.db, "other-1", "delete-other-1").expect("delete other");
    let mut other = undo_node(&tree, "scene-a1", "undo-other");
    other["id"] = json!("other-1");
    other["parentId"] = Value::Null;
    assert_refused(&tree.db, other, BINDING, "id deleted elsewhere");
}

/// T2b：別の delete（J2）の子の id は、J1 の journal では作れない。
#[test]
fn one_deletes_journal_does_not_create_another_deletes_nodes() {
    let tree = build_tree();
    let (before_z, receipt_z) = seed_tree(
        &tree.db,
        &[
            ("folder-z", "folder", None),
            ("scene-z1", "scene", Some("folder-z")),
        ],
    );
    assert_ne!(tree.receipt["undoJournalId"], receipt_z["undoJournalId"]);
    // folder-a は戻っている（J1 の root）。J2 の子 scene-z1 を J1 の名で作る。
    create_wire(&tree.db, undo_node(&tree, "folder-a", "undo-a-root")).expect("root");
    let mut foreign = undo_payload_with_state(
        "scene-z1",
        "scene",
        &before_z["scene-z1"],
        &tree.receipt,
        "undo-z1-under-j1",
    );
    foreign["parentId"] = json!("folder-a");
    assert_refused(&tree.db, foreign, BINDING, "another delete's child");
    // J2 の名なら J2 自身の root から戻る。
    create_wire(
        &tree.db,
        undo_payload_with_state(
            "folder-z",
            "folder",
            &before_z["folder-z"],
            &receipt_z,
            "undo-z-root",
        ),
    )
    .expect("J2 restores its own root");
}

/// T2c：root は戻っていても、同じ journal の root をもう 1 度 create しても行は変わらない
/// （`restoreState` で既存の行を書き換えられない）。
#[test]
fn a_replay_create_cannot_overwrite_a_row_that_already_exists() {
    let tree = build_tree();
    create_wire(&tree.db, undo_node(&tree, "folder-a", "undo-a-root")).expect("root");
    let existing = row(&tree.db, "folder-a").expect("restored root");
    let mut again = undo_node(&tree, "folder-a", "undo-a-root-again");
    again["restoreState"]["intent"] = json!("overwritten");
    again["title"] = json!("overwritten");
    let before = row_counts(&tree.db);
    create_wire(&tree.db, again).expect_err("the id already exists");
    assert_eq!(row_counts(&tree.db), before);
    assert_eq!(row(&tree.db, "folder-a").expect("row"), existing);
}

/// T2d：別 project の payload では、project の journal を名指ししても作れない。
#[test]
fn a_replay_journal_of_another_project_creates_nothing() {
    let tree = build_tree();
    create_wire(&tree.db, undo_node(&tree, "folder-a", "undo-a-root")).expect("root");
    let mut foreign = undo_node(&tree, "scene-a1", "undo-a1-foreign");
    foreign["projectId"] = json!("undo-p2");
    foreign["parentId"] = Value::Null;
    let before = row_counts(&tree.db);
    let error = create_wire(&tree.db, foreign).expect_err("journal belongs to another project");
    // Refused by the lineage check (the forward transaction is not in that project),
    // before the binding is looked at.
    assert!(
        error.to_string().contains("not in the active project"),
        "{error}"
    );
    assert_eq!(row_counts(&tree.db), before);
    assert!(row(&tree.db, "scene-a1").is_none());
}

/// T2e／T2e'／T2h：壊れた・偽の記録、project の違う記録、id が別の欄に現れるだけの記録は、
/// 子の create を通さない（fail closed。文言は束縛の拒否と同じ）。
#[test]
fn a_damaged_or_forged_delete_record_does_not_bind_a_child() {
    let forged: Vec<(&str, Option<String>)> = vec![
        ("sql null", None),
        ("not json", Some("not json".to_string())),
        ("an array", Some("[]".to_string())),
        ("no nodes", Some(json!({"rootId": "folder-a"}).to_string())),
        ("empty nodes", Some(json!({"rootId": "folder-a", "nodes": []}).to_string())),
        ("nodes is not an array", Some(json!({"rootId": "folder-a", "nodes": {"id": "scene-a1", "projectId": P}}).to_string())),
        ("root id differs", Some(json!({"rootId": "folder-x", "nodes": [{"id": "scene-a1", "projectId": P}]}).to_string())),
        ("no root id", Some(json!({"nodes": [{"id": "scene-a1", "projectId": P}]}).to_string())),
        ("the node has no project", Some(json!({"rootId": "folder-a", "nodes": [{"id": "scene-a1"}]}).to_string())),
        ("the node is of another project", Some(json!({"rootId": "folder-a", "nodes": [{"id": "scene-a1", "projectId": "undo-p2"}]}).to_string())),
        ("the id is not a string", Some(json!({"rootId": "folder-a", "nodes": [{"id": 7, "projectId": P}]}).to_string())),
        (
            // id が別の node の parentId・本文・title にだけ現れる（部分一致で通してはならない）。
            "the id only appears in other fields",
            Some(json!({"rootId": "folder-a", "nodes": [
                {"id": "folder-a", "projectId": P, "content": "scene-a1", "title": "scene-a1"},
                {"id": "x-1", "projectId": P, "parentId": "scene-a1", "content": "{\"id\":\"scene-a1\"}"}
            ]}).to_string()),
        ),
    ];
    for (label, record) in forged {
        let tree = build_tree();
        create_wire(&tree.db, undo_node(&tree, "folder-a", "undo-a-root")).expect("root");
        forge_record(&tree.db, &tree.receipt, record.as_deref());
        assert_refused(
            &tree.db,
            undo_node(&tree, "scene-a1", "undo-a1"),
            BINDING,
            label,
        );
        assert!(row(&tree.db, "scene-a1").is_none(), "{label}");
    }
}

/// root（journal の entity_id）の create は記録を読まない：記録が壊れていても、これまでどおり戻る
/// （子の create だけが記録に頼る）。
#[test]
fn the_root_is_put_back_without_reading_the_record() {
    let tree = build_tree();
    forge_record(&tree.db, &tree.receipt, None);
    create_wire(&tree.db, undo_node(&tree, "folder-a", "undo-a-root")).expect("root");
    assert_recreated(&tree.before["folder-a"], &row(&tree.db, "folder-a").unwrap());
}

/// T2f：journal が delete のものでなければ（op_kind／entity_kind の違い）、記録に id があっても通さない。
#[test]
fn a_journal_that_is_not_a_delete_does_not_bind_a_child() {
    for op_kind in ["create", "update"] {
        let tree = build_tree();
        create_wire(&tree.db, undo_node(&tree, "folder-a", "undo-a-root")).expect("root");
        forge_op_kind(&tree.db, &tree.receipt, op_kind);
        assert_refused(
            &tree.db,
            undo_node(&tree, "scene-a1", "undo-a1"),
            BINDING,
            op_kind,
        );
    }
    let tree = build_tree();
    create_wire(&tree.db, undo_node(&tree, "folder-a", "undo-a-root")).expect("root");
    tree.db
        .with_conn(|conn| {
            conn.execute(
                "UPDATE undo_journal SET entity_kind = 'codex_entry' WHERE id = ?1",
                [journal_id(&tree.receipt)],
            )?;
            Ok(())
        })
        .expect("forge entity_kind");
    assert_refused(
        &tree.db,
        undo_node(&tree, "scene-a1", "undo-a1"),
        BINDING,
        "entity_kind",
    );
}

/// T2g：緩むのは `("create", Undo)` だけ。Redo の create・delete・patch は、記録にある id でも
/// `entity_id == node_id` を要求する（descendant の id では通らない）。
#[test]
fn only_an_undo_create_may_name_a_recorded_descendant() {
    // ("create", Redo)：journal を create のものに偽る（実際の redo of create の形）。
    let tree = build_tree();
    forge_op_kind(&tree.db, &tree.receipt, "create");
    let mut redo_create = undo_node(&tree, "scene-a1", "redo-a1");
    redo_create["origin"] = json!("redo");
    redo_create["parentId"] = Value::Null;
    redo_create
        .as_object_mut()
        .expect("object")
        .remove("restoreState");
    assert_refused(&tree.db, redo_create, BINDING, "create/redo");
    assert!(row(&tree.db, "scene-a1").is_none());

    // ("delete", Redo)：journal は delete のまま。descendant が生きていても消せない。
    let tree = build_tree();
    live_node(&tree.db, "scene-a1");
    let before = row_counts(&tree.db);
    let error = replay_delete(&tree.db, "scene-a1", "redo", &tree.receipt, "redo-del-a1")
        .expect_err("delete/redo");
    assert!(error.to_string().contains(BINDING), "{error}");
    assert_eq!(row_counts(&tree.db), before);
    assert!(row(&tree.db, "scene-a1").is_some());

    // ("delete", Undo)：journal を create のものに偽る。
    let tree = build_tree();
    forge_op_kind(&tree.db, &tree.receipt, "create");
    live_node(&tree.db, "scene-a1");
    let error = replay_delete(&tree.db, "scene-a1", "undo", &tree.receipt, "undo-del-a1")
        .expect_err("delete/undo");
    assert!(error.to_string().contains(BINDING), "{error}");
    assert!(row(&tree.db, "scene-a1").is_some());

    // ("patch", Undo／Redo)：journal を update のものに偽る。
    for origin in ["undo", "redo"] {
        let tree = build_tree();
        forge_op_kind(&tree.db, &tree.receipt, "update");
        live_node(&tree.db, "scene-a1");
        let error = replay_patch(
            &tree.db,
            "scene-a1",
            origin,
            &tree.receipt,
            &format!("{origin}-patch-a1"),
        )
        .expect_err("patch");
        assert!(error.to_string().contains(BINDING), "{origin}: {error}");
        assert!(row(&tree.db, "scene-a1").expect("row")["intent"].is_null());
    }
}

/// T2i：`restoreState` を付けても、記録に無い id の create は束縛で先に拒まれる。
#[test]
fn restore_state_does_not_open_a_create_that_the_journal_did_not_record() {
    let tree = build_tree();
    let mut ghost = undo_node(&tree, "scene-a1", "undo-ghost-state");
    ghost["id"] = json!("ghost-2");
    ghost["parentId"] = Value::Null;
    ghost["restoreState"]["intent"] = json!("planted");
    assert_refused(&tree.db, ghost, BINDING, "ghost with restoreState");
    assert!(row(&tree.db, "ghost-2").is_none());
}

/// T1：中身のある章（入れ子の folder・場面・note）を消して、親が先の順に各 node を
/// undo すると、全 node が削除前の行に戻る。
#[test]
fn undo_of_a_folder_subtree_returns_every_node_as_it_was() {
    let tree = build_tree();
    let journals = count(&tree.db, "SELECT COUNT(*) FROM undo_journal");
    let transactions = count(
        &tree.db,
        "SELECT COUNT(*) FROM narrative_change_transactions",
    );
    assert_eq!(count(&tree.db, "SELECT COUNT(*) FROM tree_nodes"), 0);
    for (id, _, _) in TREE_NODES {
        create_wire(&tree.db, undo_node(&tree, id, &format!("undo-{id}")))
            .unwrap_or_else(|error| panic!("undo {id}: {error}"));
    }
    for (id, _, _) in TREE_NODES {
        assert_recreated(&tree.before[id], &row(&tree.db, id).unwrap());
    }
    // 復元した場面には Scope の束縛が従来どおり付く。
    assert_eq!(
        count(
            &tree.db,
            "SELECT COUNT(*) FROM narrative_scene_scope_bindings
              WHERE scene_id IN ('scene-a1', 'scene-b1')"
        ),
        2
    );
    assert_eq!(count(&tree.db, "SELECT COUNT(*) FROM tree_nodes_fts"), 5);
    // 復元した場面の束縛は、履歴の再生なので既定を受け継がず `unknown`（UnknownRepairOrRestore）で作られる。
    assert_eq!(
        count(
            &tree.db,
            "SELECT COUNT(*) FROM narrative_scene_scope_bindings
              WHERE scene_id IN ('scene-a1', 'scene-b1') AND compatibility_marker = 'unknown'"
        ),
        2
    );
    // undo の create は journal を増やさず、node ごとに forward の delete を指す undo の
    // transaction が 1 件ずつ付く。
    assert_eq!(
        count(&tree.db, "SELECT COUNT(*) FROM undo_journal"),
        journals
    );
    assert_eq!(
        count(
            &tree.db,
            "SELECT COUNT(*) FROM narrative_change_transactions"
        ),
        transactions + 5
    );
    let forward = tree.receipt["maintenanceTransactionId"]
        .as_str()
        .expect("forward transaction");
    assert_eq!(
        count(
            &tree.db,
            &format!(
                "SELECT COUNT(*) FROM narrative_change_transactions
                  WHERE cause_kind = 'undo' AND original_transaction_id = '{forward}'
                    AND undo_journal_id = '{}'",
                journal_id(&tree.receipt)
            )
        ),
        5
    );
}

/// T3：親より先の子は、journal の束縛を通っても親の検査で拒まれ、何も書かれない。
/// 親を作ってから、同じ requestId の同じ子が通る。
#[test]
fn a_child_is_refused_until_its_parent_is_back() {
    let tree = build_tree();
    let child = undo_node(&tree, "scene-a1", "undo-a1");
    let error = create_wire(&tree.db, child.clone()).expect_err("parent is not there");
    assert!(error.to_string().contains("parent"), "{error}");
    assert!(
        !error.to_string().contains(BINDING),
        "the binding passes; the parent check refuses: {error}"
    );
    assert_eq!(count(&tree.db, "SELECT COUNT(*) FROM tree_nodes"), 0);
    create_wire(&tree.db, undo_node(&tree, "folder-a", "undo-a-root")).expect("root");
    create_wire(&tree.db, child).expect("same child after its parent");
    assert!(row(&tree.db, "scene-a1").is_some());
}

/// T4：途中で止まっても、残りを別の requestId で続けられる。同じ requestId の再送は
/// 記録済みの応答を返し、行は増えない。
#[test]
fn an_interrupted_subtree_undo_resumes_and_replays_idempotently() {
    let tree = build_tree();
    let root = undo_node(&tree, "folder-a", "undo-a-root");
    let first = create_wire(&tree.db, root.clone()).expect("root");
    create_wire(&tree.db, undo_node(&tree, "scene-a1", "undo-a1")).expect("first child");
    // ここで止まったとする。root の再送は記録済みの応答で、行は増えない。
    let nodes = count(&tree.db, "SELECT COUNT(*) FROM tree_nodes");
    assert_eq!(create_wire(&tree.db, root).expect("replay"), first);
    assert_eq!(count(&tree.db, "SELECT COUNT(*) FROM tree_nodes"), nodes);
    // 残りを続ける（親が先）。
    for id in ["folder-b", "scene-b1", "note-b2"] {
        create_wire(&tree.db, undo_node(&tree, id, &format!("undo-{id}")))
            .unwrap_or_else(|error| panic!("resume {id}: {error}"));
    }
    for (id, _, _) in TREE_NODES {
        assert_recreated(&tree.before[id], &row(&tree.db, id).unwrap());
    }
    // 別の requestId で同じ id をもう 1 度作っても、行は 1 つのまま変わらない（二重適用）。
    let before = row_counts(&tree.db);
    let mut again = undo_node(&tree, "scene-a1", "undo-a1-again");
    again["restoreState"]["intent"] = json!("overwritten");
    create_wire(&tree.db, again).expect_err("the id already exists");
    assert_eq!(row_counts(&tree.db), before);
    assert_eq!(
        row(&tree.db, "scene-a1").expect("row")["intent"],
        json!("intent-scene-a1")
    );
}

fn replay_delete_all(tree: &Tree, origin: &str, req: &str) -> Value {
    replay_delete(&tree.db, "folder-a", origin, &tree.receipt, req)
        .unwrap_or_else(|error| panic!("{origin} delete: {error}"))
}

/// T5：全部戻した後に何も変えずに redo（root の delete。journal は書き直されない）、
/// 再 undo。記録にある node はすべて戻り、記録に無い node は戻せない。
#[test]
fn redo_then_undo_again_restores_the_recorded_nodes_only() {
    let tree = build_tree();
    for (id, _, _) in TREE_NODES {
        create_wire(&tree.db, undo_node(&tree, id, &format!("undo-{id}"))).expect("undo");
    }
    let first = row(&tree.db, "scene-a1").unwrap();
    let record_before = journal_record(&tree.db, &tree.receipt);

    replay_delete_all(&tree, "redo", "redo-delete-tree");
    assert_eq!(count(&tree.db, "SELECT COUNT(*) FROM tree_nodes"), 0);
    // redo は journal を書き直さない：記録は最初の削除のまま。
    assert_eq!(journal_record(&tree.db, &tree.receipt), record_before);

    for (id, _, _) in TREE_NODES {
        create_wire(&tree.db, undo_node(&tree, id, &format!("reundo-{id}")))
            .unwrap_or_else(|error| panic!("second undo {id}: {error}"));
    }
    for (id, _, _) in TREE_NODES {
        assert_recreated(&tree.before[id], &row(&tree.db, id).unwrap());
    }
    assert_recreated(&first, &row(&tree.db, "scene-a1").unwrap());
    let mut late = undo_node(&tree, "scene-b1", "reundo-added-later");
    late["id"] = json!("added-later");
    late["parentId"] = json!("folder-b");
    assert_refused(&tree.db, late, BINDING, "a node the record does not hold");
    assert!(row(&tree.db, "added-later").is_none());
}

/// T5b：undo の後に章へ足した node（記録に無い）があれば、redo は断り、何も消えない。
#[test]
fn redo_is_refused_while_a_node_outside_the_record_is_inside() {
    let tree = build_tree();
    for (id, _, _) in TREE_NODES {
        create_wire(&tree.db, undo_node(&tree, id, &format!("undo-{id}"))).expect("undo");
    }
    let mut added = create_payload("added-later", "scene", Some("folder-b"));
    added["requestId"] = json!("create-added-later");
    create(&tree.db, added).expect("added after the undo");
    let before = row_counts(&tree.db);

    let error = replay_delete(
        &tree.db,
        "folder-a",
        "redo",
        &tree.receipt,
        "redo-delete-tree",
    )
    .expect_err("a node the record does not hold is inside");

    assert!(
        error
            .to_string()
            .contains("TREE_DELETE_REDO_CONTENT_CHANGED"),
        "{error}"
    );
    assert_eq!(
        row_counts(&tree.db),
        before,
        "nothing is deleted or written"
    );
}

/// T6：子の create の feed event は `create`・before 無しで、delete の event に連なる
/// （continuity の拒否が出ない）。
#[test]
fn a_child_undo_continues_the_feed_the_delete_wrote() {
    let tree = build_tree();
    for (id, _, _) in TREE_NODES {
        create_wire(&tree.db, undo_node(&tree, id, &format!("undo-{id}"))).expect("undo");
    }
    let undo_creates = count(
        &tree.db,
        "SELECT COUNT(*)
           FROM narrative_change_transactions feed_tx
           JOIN narrative_change_events event ON event.transaction_id = feed_tx.id
          WHERE feed_tx.cause_kind = 'undo'
            AND event.mutation_kind = 'create'
            AND event.before_version IS NULL
            AND event.after_version IS NOT NULL
            AND json_extract(event.object_key_json, '$.kind') <> 'scene-scope'",
    );
    assert_eq!(undo_creates, 5, "an event per node, none with a before");
    let undo_scopes = count(
        &tree.db,
        "SELECT COUNT(*)
           FROM narrative_change_transactions feed_tx
           JOIN narrative_change_events event ON event.transaction_id = feed_tx.id
          WHERE feed_tx.cause_kind = 'undo'
            AND event.mutation_kind = 'create'
            AND json_extract(event.object_key_json, '$.kind') = 'scene-scope'",
    );
    let deleted_events = count(
        &tree.db,
        "SELECT COUNT(*)
           FROM narrative_change_transactions feed_tx
           JOIN narrative_change_events event ON event.transaction_id = feed_tx.id
          WHERE feed_tx.cause_kind = 'forward' AND feed_tx.request_id = 'delete-folder-a'
            AND json_extract(event.object_key_json, '$.kind') <> 'scene-scope'",
    );
    assert_eq!(deleted_events, 5, "the delete wrote an event per node");
    let deleted_scopes = count(
        &tree.db,
        "SELECT COUNT(*)
           FROM narrative_change_transactions feed_tx
           JOIN narrative_change_events event ON event.transaction_id = feed_tx.id
          WHERE feed_tx.cause_kind = 'forward' AND feed_tx.request_id = 'delete-folder-a'
            AND json_extract(event.object_key_json, '$.kind') = 'scene-scope'",
    );
    assert_eq!(
        (deleted_scopes, undo_scopes),
        (2, 2),
        "each scene with a scope record gets a delete and a create event"
    );
}

/// T7（測定。通常は走らせない）：大きい章の undo の時間。debug build の値で、閾値の assert は置かない。
/// `cargo test -p grimodex-db --test tree_node_restore_state -- --ignored --nocapture`
#[test]
#[ignore = "measurement"]
fn measure_a_large_folder_undo() {
    let scenes: usize = std::env::var("UNDO_SCENES")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(300);
    let body_kib: usize = std::env::var("UNDO_BODY_KIB")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(20);
    let db = new_db();
    create(&db, create_payload("big-folder", "folder", None)).expect("folder");
    let body = "あ".repeat(body_kib * 1024 / 3);
    for index in 0..scenes {
        let id = format!("big-{index}");
        create(&db, create_payload(&id, "scene", Some("big-folder"))).expect("scene");
        patch(
            &db,
            &id,
            &format!("patch-{id}"),
            json!({ "content": format!("{{\"t\":\"{body}\"}}") }),
        )
        .expect("body");
    }
    let before = row(&db, "big-folder").expect("folder row");
    let receipt = delete(&db, "big-folder", "delete-big").expect("delete");
    let journal_bytes = count(
        &db,
        "SELECT length(before_json) FROM undo_journal WHERE entity_id = 'big-folder' AND op_kind = 'delete'",
    );
    let started = std::time::Instant::now();
    create_wire(
        &db,
        undo_payload_with_state("big-folder", "folder", &before, &receipt, "undo-big-folder"),
    )
    .expect("root");
    let root = started.elapsed();
    let children_started = std::time::Instant::now();
    for index in 0..scenes {
        let id = format!("big-{index}");
        let node = json!({
            "id": id, "parentId": "big-folder", "nodeType": "scene",
            "title": format!("Title {id}"), "sortOrder": "a0", "synopsis": "syn",
            "status": "draft", "content": "{}"
        });
        create_wire(
            &db,
            undo_create_payload(&node, &receipt, &format!("undo-{id}")),
        )
        .unwrap_or_else(|error| panic!("undo {id}: {error}"));
    }
    let children = children_started.elapsed();
    eprintln!(
        "undo of {scenes} scenes x {body_kib} KiB: journal {journal_bytes} bytes, \
         root {root:?}, children {children:?} ({:?} each), total {:?}",
        children / scenes as u32,
        started.elapsed()
    );
}

// ---- 新しいメモの作成と一緒に渡す AI への渡し方 ----

fn note_with_mode(id: &str, mode: Value) -> Value {
    let mut payload = create_payload(id, "note", None);
    payload["contextMode"] = mode;
    payload
}

/// 全部の表の行数。作成で増える記録を、書き方どうしで比べる。
fn all_table_counts(db: &Database) -> std::collections::BTreeMap<String, i64> {
    let tables: Vec<String> = db
        .with_conn(|conn| {
            let mut statement = conn.prepare(
                "SELECT name FROM sqlite_master
                  WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'
                    AND name NOT LIKE '%\\_fts%' ESCAPE '\\'",
            )?;
            let names = statement.query_map([], |r| r.get::<_, String>(0))?;
            Ok(names.collect::<Result<Vec<_>, _>>()?)
        })
        .expect("tables");
    tables
        .into_iter()
        .map(|table| {
            let rows = count(db, &format!("SELECT COUNT(*) FROM \"{table}\""));
            (table, rows)
        })
        .collect()
}

fn text(db: &Database, sql: &str) -> String {
    db.with_conn(|conn| Ok(conn.query_row(sql, [], |r| r.get(0))?))
        .expect("text")
}

#[test]
fn a_new_note_is_created_with_each_context_mode() {
    let db = new_db();
    for mode in ["hidden", "suppress", "mentioned", "always"] {
        let id = format!("note-{mode}");
        let response = create_wire(&db, note_with_mode(&id, json!(mode))).expect(mode);
        assert_eq!(response["contextMode"], json!(mode));
        assert_eq!(row(&db, &id).unwrap()["contextMode"], json!(mode));
    }
    create_wire(&db, create_payload("note-plain", "note", None)).expect("plain");
    assert_eq!(row(&db, "note-plain").unwrap()["contextMode"], Value::Null);
}

#[test]
fn a_context_mode_adds_no_record_to_a_note_create() {
    let plain = new_db();
    create_wire(&plain, create_payload("note", "note", None)).expect("plain");
    let with_mode = new_db();
    create_wire(&with_mode, note_with_mode("note", json!("suppress"))).expect("with mode");
    assert_eq!(all_table_counts(&with_mode), all_table_counts(&plain));

    // 変更の記録の中身は同じ。控えの行だけが、渡した値を持つ。
    let event = "SELECT domain || op_type || payload FROM change_events WHERE entity_id = 'note'";
    assert_eq!(text(&with_mode, event), text(&plain, event));
    let journal = |db: &Database| {
        let raw = text(
            db,
            "SELECT after_json FROM undo_journal WHERE entity_id = 'note'",
        );
        let mut after: serde_json::Map<String, Value> = serde_json::from_str(&raw).expect("json");
        let mode = after.insert("contextMode".into(), Value::Null);
        for clock in ["createdAt", "updatedAt"] {
            after.insert(clock.into(), Value::Null);
        }
        (after, mode)
    };
    let (plain_after, plain_mode) = journal(&plain);
    let (mode_after, mode) = journal(&with_mode);
    assert_eq!(mode_after, plain_after);
    assert_eq!(plain_mode, Some(Value::Null));
    assert_eq!(mode, Some(json!("suppress")));

    // 作ってから設定する 2 回の書込みより、記録は少ない。
    let twice = new_db();
    create_wire(&twice, create_payload("note", "note", None)).expect("create");
    patch(
        &twice,
        "note",
        "set-mode",
        json!({ "contextMode": "suppress" }),
    )
    .expect("patch");
    let (once, twice) = (all_table_counts(&with_mode), all_table_counts(&twice));
    assert!(once["undo_journal"] < twice["undo_journal"]);
    assert!(once["change_events"] < twice["change_events"]);
}

#[test]
fn a_context_mode_is_part_of_the_resend_fingerprint_only_when_given() {
    let db = new_db();
    let first = create_wire(&db, note_with_mode("note", json!("hidden"))).expect("create");
    let again = create_wire(&db, note_with_mode("note", json!("hidden"))).expect("resend");
    assert_eq!(again, first);
    for changed in [
        note_with_mode("note", json!("always")),
        create_payload("note", "note", None),
    ] {
        let error = create_wire(&db, changed).expect_err("another request");
        assert!(
            error
                .to_string()
                .contains("TREE_NODE_CREATE_REQUEST_CONFLICT"),
            "{error}"
        );
    }
    assert_eq!(row(&db, "note").unwrap()["contextMode"], json!("hidden"));
}

#[test]
fn a_context_mode_is_refused_outside_a_new_note() {
    let db = new_db();
    let (before, receipt) = seeded_scene(&db, "scene-kept");
    let before_counts = all_table_counts(&db);
    let of_type = |node_type: &str| {
        let mut payload = create_payload("refused", node_type, None);
        payload["contextMode"] = json!("suppress");
        payload
    };
    let mut undo = undo_payload_with_state("scene-kept", "note", &before, &receipt, "undo-mode");
    undo["contextMode"] = json!("suppress");
    for (payload, expected) in [
        (of_type("scene"), "only accepted for a new note"),
        (of_type("folder"), "only accepted for a new note"),
        (undo, "only accepted for a new note"),
        (
            note_with_mode("refused", json!("other")),
            "contextMode must be",
        ),
        (note_with_mode("refused", json!("")), "contextMode must be"),
        (note_with_mode("refused", Value::Null), "invalid type"),
        (note_with_mode("refused", json!(1)), "invalid type"),
    ] {
        let label = payload.to_string();
        let error = create_wire(&db, payload).expect_err(&label);
        assert!(error.to_string().contains(expected), "{label}: {error}");
    }
    assert!(row(&db, "refused").is_none());
    assert_eq!(all_table_counts(&db), before_counts);
}
