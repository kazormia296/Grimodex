use super::{fixture, tree_create_payload, tree_delete_payload, tree_patch_payload};
use crate::domain_writes::{tree_node_create, tree_node_delete, tree_node_patch};
use crate::editor_stickies::{self as sticky, Entry};
use crate::narrative_extraction::change_feed::NarrativeChangeOrigin;
use crate::Database;
use serde_json::{json, Value};

fn create(db: &Database, id: &str, previous: Option<Value>) -> anyhow::Result<Entry> {
    let mut payload = json!({
        "id": id, "projectId": "p1", "documentKey": "tree:database:moved",
        "body": "メモ", "paletteId": "default", "colorSlot": 0,
        "inlineOffset": 0, "blockOffset": 0, "zIndex": 0
    });
    if let Some(version) = previous {
        payload["previousVersion"] = version;
    }
    sticky::create(db, serde_json::from_value(payload)?)
}

fn save(db: &Database, row: &Entry, body: &str) -> anyhow::Result<Entry> {
    sticky::update(
        db,
        sticky::UpdatePayload {
            project_id: row.project_id.clone(),
            sticky_id: row.id.clone(),
            base_version: row.version,
            patch: sticky::Patch {
                body: Some(body.into()),
                ..Default::default()
            },
        },
    )
}

fn remove(db: &Database, row: &Entry) {
    sticky::delete(
        db,
        sticky::DeletePayload {
            project_id: row.project_id.clone(),
            sticky_id: row.id.clone(),
            base_version: row.version,
        },
    )
    .unwrap();
}

#[test]
fn 削除の取り消しを繰り返しても直近の二回の入力を保つ() {
    let db = fixture();
    let initial = create(&db, "a", None).unwrap();
    assert_eq!(initial.version, 0);
    let first = save(&db, &initial, "甲").unwrap();
    let mut current = save(&db, &first, "甲乙").unwrap();
    for (one, both) in [("丙", "丙丁"), ("戊", "戊己")] {
        let deleted = current;
        remove(&db, &deleted);
        let restored = create(&db, "a", Some(json!(deleted.version))).unwrap();
        let first = save(&db, &restored, one).unwrap();
        current = save(&db, &first, both).unwrap();
        let error = save(&db, &deleted, "別の入力").unwrap_err();
        assert!(error.to_string().contains("EDITOR_STICKY_CONFLICT"));
        assert!(restored.version > deleted.version);
        assert_eq!(current.body, both);
        assert_eq!(
            sticky::list(&db, "p1".into(), "tree:database:moved".into()).unwrap(),
            [current.clone()]
        );
    }
}

#[test]
fn 表の最大版を引き継ぎ安全な整数の範囲で作成する() {
    let db = fixture();
    let max = 9_007_199_254_740_991_i64;
    for invalid in [
        json!(-1),
        json!(max),
        json!(max + 1),
        json!(0.5),
        json!("1"),
        Value::Null,
    ] {
        assert!(create(&db, "bad", Some(invalid)).is_err());
    }
    assert_eq!(create(&db, "a", Some(json!(4))).unwrap().version, 5);
    assert_eq!(create(&db, "b", Some(json!(0))).unwrap().version, 6);
    assert_eq!(create(&db, "c", Some(json!(max - 1))).unwrap().version, max);
    assert!(create(&db, "d", Some(json!(0))).is_err());
    assert_eq!(create(&db, "d", None).unwrap().version, 0);
}

#[test]
fn 復元した場面と付箋をそれぞれの版で更新できる() {
    let db = fixture();
    let initial = create(&db, "a", None).unwrap();
    let saved = save(&db, &initial, "メモ").unwrap();
    let deleted = tree_node_delete(&db, tree_delete_payload("moved")).unwrap();
    let mut undo = tree_create_payload("moved", "scene", "a0", None);
    undo.origin = NarrativeChangeOrigin::Undo;
    undo.original_transaction_id = Some(
        deleted["maintenanceTransactionId"]
            .as_str()
            .unwrap()
            .to_owned(),
    );
    undo.undo_journal_id = Some(deleted["undoJournalId"].as_str().unwrap().into());
    let owner = tree_node_create(&db, undo).unwrap();
    let restored = create(&db, "a", Some(json!(saved.version))).unwrap();
    assert!(restored.version > saved.version);
    let patch = tree_patch_payload(
        "moved",
        serde_json::Map::from_iter([("title".into(), json!("新しい名前"))]),
        Some(owner["version"].as_i64().unwrap()),
        "2026-12-01T00:00:00Z",
    );
    let updated = tree_node_patch(&db, patch).unwrap();
    assert_eq!(updated["title"], "新しい名前");
    let edited = save(&db, &restored, "追記").unwrap();
    remove(&db, &edited);
}
