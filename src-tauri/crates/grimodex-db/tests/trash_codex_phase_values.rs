//! 項目の削除を履歴から取り消す場合と、ゴミ箱から写しを戻す場合の段階値。
#[path = "../test-support/adapter.rs"]
mod test_support;

use anyhow::Result;
use grimodex_db::{agent_writes as agent, trash_bin, Database};
use serde_json::{from_value, json, Value};

const PROJECT: &str = "default-project";

fn run(db: &Database, sql: &str) -> Result<()> {
    db.with_conn(|conn| Ok(conn.execute_batch(sql)?))
}

fn seed() -> Result<Database> {
    let db = test_support::current_schema_memory()?;
    run(
        &db,
        "INSERT INTO codex_entries(id,project_id,type,name) VALUES
            ('x','default-project','character','X'),('y','default-project','character','Y');
         INSERT INTO tree_nodes(id,project_id,node_type,title) VALUES('s','default-project','scene','S');
         INSERT INTO codex_detail_definitions(id,project_id,type_slug,name) VALUES
            ('age','default-project','character','年齢'),('clear','default-project','character','空欄'),
            ('inherit','default-project','character','継承');
         INSERT INTO codex_detail_values(id,entry_id,definition_id,value) VALUES
            ('v','x','age','20'),('c','x','clear','基本'),('i','x','inherit','基本');
         INSERT INTO codex_entry_phases(id,entry_id,label,anchor_node_id) VALUES
            ('h','x','後半','s'),('other','y','別項目',NULL);
         INSERT INTO codex_phase_detail_overrides(phase_id,definition_id,value) VALUES
            ('h','age','30'),('h','clear',NULL),('other','age','別項目の値');",
    )?;
    Ok(db)
}

fn request(origin: &str, deleted: &Value) -> Value {
    let id = uuid::Uuid::new_v4().to_string();
    let mut q = json!({
        "requestId":id,"eventUid":id,"projectId":PROJECT,"sessionId":"session","surface":"manual",
        "entryId":"x","origin":origin,"authorityRoute":"human-direct","caller":"human-ui",
        "controls":["runtime-policy","actor-context","typed-writer","occ","change-event","change-feed"]
    });
    if origin != "human" {
        q["authorityRoute"] = json!("history-replay");
        q["caller"] = json!("history-controller");
        q["controls"] = json!([
            "original-transaction",
            "journal-lineage",
            "typed-writer",
            "occ",
            "change-event",
            "change-feed"
        ]);
        q["originalTransactionId"] = deleted["maintenanceTransactionId"].clone();
        q["undoJournalId"] = deleted["undoJournalId"].clone();
    }
    q
}

fn delete(db: &Database, original: Option<&Value>) -> Result<Value> {
    let mut q = match original {
        None => request("human", &Value::Null),
        Some(deleted) => request("redo", deleted),
    };
    let entry = db.execute("SELECT version FROM codex_entries WHERE id='x'", &[], "get")?;
    q["baseVersion"] = entry[0]["version"].clone();
    q["collectLinks"] = json!(true);
    agent::renderer_codex_delete_wire_impl(db, from_value(q.clone())?, from_value(q)?)
}

fn undo(db: &Database, original: &Value, latest: &Value) -> Result<Value> {
    let mut q = request("undo", original);
    q["typeSlug"] = json!("character");
    q["name"] = json!("X");
    q["authorshipSpans"] = json!([]);
    q["linkReceiptId"] = latest["linkSnapshot"]["receiptId"].clone();
    agent::renderer_codex_create_wire_impl(db, from_value(q.clone())?, from_value(q)?)
}

fn record(db: &Database, deleted: &Value) -> Result<()> {
    let payload = json!({"originalId":"x","name":"X","category":"character",
        "contextMode":"mentioned","phases":deleted["deletedPhases"]});
    trash_bin::create(
        db,
        from_value(json!({
            "id":"item","projectId":PROJECT,"kind":"structure-item","subKind":"codex-entry",
            "linkReceiptId":deleted["linkSnapshot"]["receiptId"],"previewText":"X",
            "payload":payload.to_string(),"charCount":0,"isInteresting":true
        }))?,
    )?;
    Ok(())
}

fn restore(db: &Database) -> Result<trash_bin::TrashBinRestoreResult> {
    trash_bin::restore(
        db,
        from_value(json!({
            "requestId":"restore","sessionId":"session","projectId":PROJECT,"itemId":"item"
        }))?,
    )
}

fn values(db: &Database, entry: &str) -> Result<Value> {
    Ok(json!(db.execute(
        "SELECT v.definition_id, v.value AS base, o.value, o.phase_id IS NOT NULL AS overridden
           FROM codex_detail_values v JOIN codex_entry_phases p ON p.entry_id=v.entry_id
           LEFT JOIN codex_phase_detail_overrides o ON o.phase_id=p.id AND o.definition_id=v.definition_id
          WHERE p.entry_id=?1 AND p.label='後半' ORDER BY v.definition_id",
        &[json!(entry)], "all",
    )?))
}

fn expected() -> Value {
    json!([
        {"definition_id":"age","base":"20","value":"30","overridden":1},
        {"definition_id":"clear","base":"基本","value":null,"overridden":1},
        {"definition_id":"inherit","base":"基本","value":null,"overridden":0}
    ])
}

#[test]
fn undo_restores_phase_values_and_explicit_null_even_after_redo() -> Result<()> {
    let db = seed()?;
    let first = delete(&db, None)?;
    assert_eq!(
        first["deletedPhases"][0]["detailOverrides"][0]["value"],
        "30"
    );
    let rows = db.execute("SELECT rows_json FROM trash_link_snapshots", &[], "get")?;
    let snapshot: Value = serde_json::from_str(rows[0]["rows_json"].as_str().unwrap())?;
    assert!(snapshot["phase_values"].get("other").is_none());
    let journal = db.execute(
        "SELECT before_json FROM undo_journal WHERE op_kind='delete'",
        &[],
        "get",
    )?;
    assert!(!journal[0]["before_json"]
        .as_str()
        .unwrap()
        .contains("\"30\""));
    assert_eq!(undo(&db, &first, &first)?["skippedLinks"], json!([]));
    assert_eq!(values(&db, "x")?, expected());
    assert!(db
        .execute("SELECT 1 FROM trash_link_snapshots", &[], "all")?
        .is_empty());
    let again = delete(&db, Some(&first))?;
    assert_ne!(again["linkSnapshot"], first["linkSnapshot"]);
    undo(&db, &first, &again)?;
    assert_eq!(values(&db, "x")?, expected());
    Ok(())
}

#[test]
fn trash_copy_preserves_phase_values_and_distinguishes_null_from_inheritance() -> Result<()> {
    let db = seed()?;
    record(&db, &delete(&db, None)?)?;
    let copy = restore(&db)?;
    assert!(copy.broken_links.is_empty());
    assert_eq!(values(&db, &copy.new_id)?, expected());
    Ok(())
}

#[test]
fn undo_and_copy_count_only_overrides_with_missing_or_changed_definitions() -> Result<()> {
    let db = seed()?;
    run(&db, "INSERT INTO codex_detail_definitions(id,project_id,type_slug,name) VALUES
        ('lost','default-project','character','削除'),('changed','default-project','character','型'),
        ('moved','default-project','character','種類');
        INSERT INTO codex_phase_detail_overrides(phase_id,definition_id,value) VALUES
        ('h','lost','削除'),('h','changed','型'),('h','moved',NULL);")?;
    let deleted = delete(&db, None)?;
    record(&db, &deleted)?;
    run(
        &db,
        "DELETE FROM codex_detail_definitions WHERE id='lost';
        UPDATE codex_detail_definitions SET field_type='dropdown' WHERE id='changed';
        UPDATE codex_detail_definitions SET type_slug='lore' WHERE id='moved';",
    )?;
    let undone = undo(&db, &deleted, &deleted)?;
    let skipped = undone["skippedLinks"].as_array().unwrap();
    assert_eq!(skipped.len(), 2);
    assert!(skipped.contains(&json!({"kind":"detail","reason":"missing","count":1})));
    assert!(skipped.contains(&json!({"kind":"detail","reason":"mismatch","count":2})));
    let copy = restore(&db)?;
    assert_eq!(copy.broken_links, ["phaseValues"; 3]);
    assert_eq!(values(&db, "x")?, expected());
    assert_eq!(values(&db, &copy.new_id)?, expected());
    let invalid = db.execute(
        "SELECT 1 FROM codex_phase_detail_overrides WHERE definition_id IN ('lost','changed','moved')",
        &[], "all",
    )?;
    assert!(invalid.is_empty());
    Ok(())
}

#[test]
fn old_snapshot_without_phase_values_still_undoes_and_uses_the_trash_payload() -> Result<()> {
    let db = seed()?;
    let deleted = delete(&db, None)?;
    record(&db, &deleted)?;
    run(
        &db,
        "UPDATE trash_link_snapshots SET rows_json=json_remove(rows_json,'$.phase_values')",
    )?;
    let undone = undo(&db, &deleted, &deleted)?;
    assert_eq!(undone["skippedLinks"], json!([]));
    let rows = values(&db, "x")?;
    assert_eq!(rows[0]["base"], "20");
    assert_eq!(rows[0]["overridden"], 0);
    assert_eq!(values(&db, &restore(&db)?.new_id)?, expected());
    Ok(())
}

#[test]
fn missing_value_is_not_an_explicit_null_and_malformed_fields_do_not_abort_restore() -> Result<()> {
    for edit in [
        "json_remove(rows_json,'$.phase_values.h.age.value')",
        "json_set(rows_json,'$.phase_values.h.age.value',42)",
        "json_set(rows_json,'$.phase_values',NULL)",
        "json_set(rows_json,'$.phase_values','broken')",
    ] {
        let db = seed()?;
        let deleted = delete(&db, None)?;
        record(&db, &deleted)?;
        run(
            &db,
            &format!("UPDATE trash_link_snapshots SET rows_json={edit}"),
        )?;
        undo(&db, &deleted, &deleted)?;
        let rows = values(&db, "x")?;
        let copy = restore(&db)?;
        assert_eq!(values(&db, &copy.new_id)?, rows, "{edit}");
        assert_eq!(rows[0]["overridden"], 0, "{edit}");
        assert_eq!(rows[0]["base"], "20");
        if edit.contains("age.value") {
            assert_eq!(rows[1], expected()[1]);
        }
    }
    Ok(())
}

#[test]
fn expired_unbound_snapshot_cannot_restore_values_from_the_journal() -> Result<()> {
    let db = seed()?;
    let deleted = delete(&db, None)?;
    run(
        &db,
        "UPDATE trash_link_snapshots SET created_at=datetime('now','-25 hours')",
    )?;
    assert_eq!(undo(&db, &deleted, &deleted)?["linksExpired"], true);
    let rows = values(&db, "x")?;
    assert_eq!(rows[0]["base"], "20");
    assert_eq!(rows[0]["overridden"], 0);
    Ok(())
}

#[test]
fn redo_does_not_delete_a_phase_value_edited_after_undo() -> Result<()> {
    let db = seed()?;
    let deleted = delete(&db, None)?;
    undo(&db, &deleted, &deleted)?;
    run(&db, "UPDATE codex_phase_detail_overrides SET value='31' WHERE phase_id='h' AND definition_id='age'")?;
    let error = delete(&db, Some(&deleted)).unwrap_err();
    assert!(error.to_string().contains("CODEX_HISTORY_CONTENT_ADDED"));
    assert_eq!(values(&db, "x")?[0]["value"], "31");
    Ok(())
}
