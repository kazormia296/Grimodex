use grimodex_db::codex_writes::renderer_codex_mutate_impl;
use grimodex_db::narrative_extraction::change_feed::narrative_object_key;
use grimodex_db::project_snapshots::{
    apply_project_snapshot_restore, create_project_snapshot, project_snapshot_restore_context,
    ApplyProjectSnapshotRestorePayload, CreateProjectSnapshotPayload, RestoreScope,
    SnapshotInsertMode, SnapshotInsertPlan, SnapshotRestoreTable,
};
use grimodex_db::Database;
use serde_json::{json, Value};
use uuid::Uuid;

fn new_db() -> anyhow::Result<Database> {
    let db = Database::new(std::path::Path::new(":memory:"))?;
    db.migrate()?;
    db.with_conn(|conn| {
        conn.execute_batch(
            "INSERT INTO projects (id, title) VALUES ('p', 'Project');
             INSERT INTO narrative_semantic_epochs (id, project_id, epoch_number, reason, created_at)
               VALUES ('epoch', 'p', 0, 'initial', '2026-08-23T00:00:00Z');
             INSERT INTO chat_sessions (id, project_id, title) VALUES ('session', 'p', 'Local');
             INSERT INTO codex_entries (id, project_id, name) VALUES ('entry', 'p', 'Owner');",
        )?;
        Ok(())
    })?;
    Ok(db)
}

fn mutate(db: &Database, operation: &str, fields: Value) -> anyhow::Result<()> {
    write(db, operation, fields).map(|_| ())
}

fn write(db: &Database, operation: &str, mut fields: Value) -> anyhow::Result<Value> {
    let request = Uuid::new_v4().to_string();
    let event = Uuid::new_v4().to_string();
    fields["operation"] = json!(operation);
    fields["projectId"] = json!("p");
    fields["sessionId"] = json!("session");
    fields["requestId"] = json!(request);
    fields["eventUid"] = json!(event);
    fields["origin"] = json!("human");
    fields["surface"] = json!("manual");
    renderer_codex_mutate_impl(
        db,
        serde_json::from_value(fields)?,
        serde_json::from_value(json!({
            "requestId": request, "eventUid": event, "origin": "human",
            "authorityRoute": "human-direct", "caller": "human-ui",
            "controls": ["runtime-policy", "actor-context", "typed-writer", "occ", "change-event", "change-feed"]
        }))?,
    )
}

fn create_phase(db: &Database) -> anyhow::Result<()> {
    mutate(
        db,
        "phase.create",
        json!({"phaseId":"phase", "entryId":"entry", "label":"First", "version":1}),
    )
}

fn update(db: &Database, base: i64) -> anyhow::Result<()> {
    mutate(
        db,
        "phase.update",
        json!({"phaseId":"phase", "baseVersion":base, "label":format!("Edit {base}")}),
    )
}

fn delete(db: &Database, expected: i64) -> anyhow::Result<()> {
    mutate(
        db,
        "phase.delete",
        json!({"phaseId":"phase", "expectedVersion":expected}),
    )
}

fn version(db: &Database, id: &str) -> anyhow::Result<i64> {
    db.with_conn(|conn| {
        Ok(conn.query_row(
            "SELECT version FROM codex_entry_phases WHERE id = ?",
            [id],
            |row| row.get(0),
        )?)
    })
}

fn snapshot(db: &Database, id: &str) -> anyhow::Result<()> {
    let codex_rows = db.execute(
        "SELECT ? AS snapshot_id, id AS entry_id, type, name, parent_id, aliases, excluded_aliases,
                summary, icon, context_mode, children_budget, notes, NULL AS body_version_id,
                created_at, updated_at FROM codex_entries WHERE project_id = 'p'",
        &[json!(id)],
        "all",
    )?;
    create_project_snapshot(
        db,
        CreateProjectSnapshotPayload {
            project_id: "p".into(),
            snapshot_id: id.into(),
            name: id.into(),
            description: None,
            created_at: "2026-08-23T00:00:00Z".into(),
            tree_rows: vec![],
            codex_rows,
            snippet_rows: vec![],
            version_ids: vec![],
        },
    )
}

fn payload(db: &Database, id: &str) -> anyhow::Result<ApplyProjectSnapshotRestorePayload> {
    let scopes = vec![RestoreScope::Codex];
    let ctx = project_snapshot_restore_context(db, "p".into(), id.into(), scopes.clone())?;
    let mut inserts = Vec::new();
    for mut row in ctx.codex_rows {
        row.remove("snapshot_id");
        row.remove("body_version_id");
        let entry = row.remove("entry_id").unwrap();
        row.insert("id".into(), entry);
        row.insert("project_id".into(), json!("p"));
        row.insert("content".into(), json!("{}"));
        row.insert("tags_cache".into(), Value::Null);
        row.insert("source_chat_message_id".into(), Value::Null);
        inserts.push(SnapshotInsertPlan {
            table: SnapshotRestoreTable::CodexEntries,
            row,
            mode: SnapshotInsertMode::Insert,
        });
    }
    for aux in ctx.aux_rows {
        let data: Value = serde_json::from_str(&aux.payload_json)?;
        for row in data["rows"].as_array().unwrap() {
            let table = serde_json::from_value(json!(aux.scope))?;
            let mode = if table == SnapshotRestoreTable::CodexTypes {
                SnapshotInsertMode::Replace
            } else {
                SnapshotInsertMode::Insert
            };
            inserts.push(SnapshotInsertPlan {
                table,
                mode,
                row: row.as_object().unwrap().clone(),
            });
        }
    }
    Ok(ApplyProjectSnapshotRestorePayload {
        project_id: "p".into(),
        snapshot_id: id.into(),
        session_id: "session".into(),
        request_id: Uuid::new_v4().to_string(),
        scopes,
        inserts,
    })
}

fn restore(db: &Database, id: &str) -> anyhow::Result<bool> {
    let key = narrative_object_key("codex_entry_phase", "phase");
    let heads = db.execute(
        "SELECT event_id FROM narrative_change_object_heads WHERE project_id = 'p' AND object_identity = ?",
        &[json!(key.to_string())], "all",
    )?;
    assert_eq!(heads.len(), 1);
    Ok(apply_project_snapshot_restore(db, payload(db, id)?)?.no_op)
}

#[test]
fn recreate_phase_after_two_restores_uses_the_written_version() -> anyhow::Result<()> {
    let db = new_db()?;
    snapshot(&db, "empty")?;
    let created = write(&db, "phase.create", json!({"phaseId":"phase", "entryId":"entry"}))?;
    assert_eq!(created["version"], 0);
    for base in 0..3 {
        update(&db, base)?;
    }
    snapshot(&db, "saved")?;
    delete(&db, 3)?;
    restore(&db, "saved")?;
    let stale = version(&db, "phase")?;
    restore(&db, "empty")?;
    let reply = write(&db, "phase.create", json!({"phaseId":"phase", "entryId":"entry", "version":4}))?;
    let recreated = version(&db, "phase")?;
    assert_eq!(reply["version"], recreated);
    for base in recreated..stale.max(recreated + 1) {
        update(&db, base)?;
    }
    let saved = || db.execute("SELECT version, label FROM codex_entry_phases WHERE id='phase'", &[], "all");
    let before = saved()?;
    let result = update(&db, stale);
    assert!(recreated > stale, "{recreated} <= {stale}; save: {result:?}");
    assert_eq!(result.unwrap_err().to_string(), "phase version conflict");
    assert_eq!(saved()?, before);
    Ok(())
}

#[test]
fn recreate_phase_counts_only_integer_versions_in_this_project() -> anyhow::Result<()> {
    let db = new_db()?;
    create_phase(&db)?;
    delete(&db, 1)?;
    db.execute("INSERT INTO codex_entry_phases(id,entry_id,version) VALUES ('other','entry','invalid')", &[], "run")?;
    create_phase(&db)?;
    assert!(version(&db, "phase")? > 1);
    Ok(())
}

fn saved_phase() -> anyhow::Result<Database> {
    let db = new_db()?;
    create_phase(&db)?;
    snapshot(&db, "saved")?;
    Ok(db)
}

fn set_captured_version(db: &Database, value: Value) -> anyhow::Result<()> {
    db.with_conn(|conn| {
        assert_eq!(
            conn.execute(
                "UPDATE project_snapshot_aux
                 SET payload_json = json_set(payload_json, '$.rows[0].version', json(?1))
                 WHERE snapshot_id = 'saved' AND scope = 'codex_entry_phases'",
                [value.to_string()],
            )?,
            1
        );
        Ok(())
    })
}

const MAX_SAFE_INTEGER: i64 = 9_007_199_254_740_991;

#[test]
fn restore_advances_past_the_largest_live_phase_version() -> anyhow::Result<()> {
    let db = saved_phase()?;
    db.execute(
        "UPDATE codex_entry_phases SET label = 'Live', version = ? WHERE id = 'phase'",
        &[json!(MAX_SAFE_INTEGER - 1)],
        "run",
    )?;
    assert!(!restore(&db, "saved")?);
    assert_eq!(version(&db, "phase")?, MAX_SAFE_INTEGER);
    Ok(())
}

#[test]
fn restore_advances_past_the_largest_captured_phase_version() -> anyhow::Result<()> {
    let db = saved_phase()?;
    update(&db, 1)?;
    set_captured_version(&db, json!(50))?;
    assert!(!restore(&db, "saved")?);
    assert_eq!(version(&db, "phase")?, 51);
    Ok(())
}

#[test]
fn restore_advances_past_the_largest_phase_head_after_version() -> anyhow::Result<()> {
    let db = saved_phase()?;
    update(&db, 1)?;
    let key = narrative_object_key("codex_entry_phase", "phase");
    db.with_conn(|conn| {
        assert_eq!(
            conn.execute(
                "UPDATE narrative_change_object_heads SET after_version = 50
                 WHERE project_id = 'p' AND object_identity = ? AND after_version = 2",
                [key.to_string()],
            )?,
            1
        );
        Ok(())
    })?;
    assert!(!restore(&db, "saved")?);
    assert_eq!(version(&db, "phase")?, 51);
    Ok(())
}

#[test]
fn restore_rejects_invalid_captured_phase_versions() -> anyhow::Result<()> {
    let db = saved_phase()?;
    for value in [
        Value::Null,
        json!("no-such-parent"),
        json!(""),
        json!("1"),
        json!(1.5),
        json!(-1),
        json!(true),
        json!(["x"]),
        json!(MAX_SAFE_INTEGER + 1),
    ] {
        set_captured_version(&db, value.clone())?;
        assert!(restore(&db, "saved").is_err(), "accepted {value}");
        assert_eq!(version(&db, "phase")?, 1);
    }
    Ok(())
}

#[test]
fn restore_is_atomic_when_the_next_phase_version_is_unsafe() -> anyhow::Result<()> {
    let db = saved_phase()?;
    db.execute(
        "UPDATE codex_entry_phases SET label = 'Live', version = ? WHERE id = 'phase'",
        &[json!(MAX_SAFE_INTEGER)],
        "run",
    )?;
    db.execute("UPDATE codex_entries SET name = 'Live owner'", &[], "run")?;
    let state = || {
        db.execute(
            "SELECT p.*, e.name, e.version AS entry_version,
                    (SELECT count(*) FROM change_events) AS events,
                    (SELECT count(*) FROM narrative_change_events) AS feed
             FROM codex_entry_phases p JOIN codex_entries e ON e.id = p.entry_id",
            &[],
            "all",
        )
    };
    let before = state()?;
    let error = restore(&db, "saved").unwrap_err();
    assert!(
        error.to_string().contains("safe integer range"),
        "{error:#}"
    );
    assert_eq!(state()?, before);
    Ok(())
}

#[test]
fn restore_advances_phase_version_past_recorded_history() -> anyhow::Result<()> {
    let db = new_db()?;
    create_phase(&db)?;
    update(&db, 1)?;
    let stale = version(&db, "phase")?;
    assert_eq!(stale, 2);
    snapshot(&db, "saved")?;
    for base in 2..5 {
        update(&db, base)?;
    }
    assert_eq!(version(&db, "phase")?, 5);
    assert!(!restore(&db, "saved")?);
    assert_eq!(version(&db, "phase")?, 6);
    assert_eq!(
        update(&db, stale).unwrap_err().to_string(),
        "phase version conflict"
    );
    assert_eq!(
        delete(&db, stale).unwrap_err().to_string(),
        "phase 'phase' version conflict or not found"
    );
    Ok(())
}

fn restore_with_unchanged_phase() -> anyhow::Result<Database> {
    let db = new_db()?;
    create_phase(&db)?;
    mutate(
        &db,
        "detail.definition.create",
        json!({"definitionId":"field", "typeSlug":"character", "name":"Field"}),
    )?;
    mutate(
        &db,
        "phase.create",
        json!({"phaseId":"other", "entryId":"entry", "version":1,
        "detailOverrides":[{"definitionId":"field", "value":"value"}]}),
    )?;
    snapshot(&db, "saved")?;
    db.execute(
        "UPDATE codex_entry_phases SET version = 4 WHERE id = 'phase'",
        &[],
        "run",
    )?;
    mutate(
        &db,
        "detail.definition.delete",
        json!({"definitionId":"field"}),
    )?;
    assert!(!restore(&db, "saved")?);
    Ok(db)
}

#[test]
fn restore_keeps_phase_version_when_row_is_unchanged() -> anyhow::Result<()> {
    let db = restore_with_unchanged_phase()?;
    assert_eq!(version(&db, "phase")?, 4);
    // 定義削除時の phase 通知で change_events の末尾が 5 に進むため、復元後の版は 6。
    assert_eq!(version(&db, "other")?, 6);
    Ok(())
}

#[test]
fn repeated_restore_of_same_snapshot_is_a_no_op() -> anyhow::Result<()> {
    let db = restore_with_unchanged_phase()?;
    let first = version(&db, "phase")?;
    assert!(restore(&db, "saved")?);
    assert_eq!(version(&db, "phase")?, first);
    assert_eq!(first, 4);
    Ok(())
}

#[test]
fn restore_of_deleted_phase_does_not_reuse_recorded_versions() -> anyhow::Result<()> {
    let db = new_db()?;
    create_phase(&db)?;
    snapshot(&db, "saved")?;
    update(&db, 1)?;
    update(&db, 2)?;
    delete(&db, 3)?;
    db.with_conn(|conn| {
        assert_eq!(
            conn.execute(
                "UPDATE narrative_change_events SET before_version = 50
             WHERE mutation_kind = 'delete' AND before_version = 3 AND after_version IS NULL",
                [],
            )?,
            1
        );
        Ok(())
    })?;
    assert!(!restore(&db, "saved")?);
    assert_eq!(version(&db, "phase")?, 51);
    Ok(())
}

#[test]
fn restore_does_not_lower_version_set_by_earlier_restore() -> anyhow::Result<()> {
    let db = new_db()?;
    snapshot(&db, "empty")?;
    create_phase(&db)?;
    snapshot(&db, "saved")?;
    update(&db, 1)?;
    update(&db, 2)?;
    assert!(!restore(&db, "saved")?);
    let first = version(&db, "phase")?;
    assert!(!restore(&db, "empty")?);
    assert!(db
        .execute("SELECT id FROM codex_entry_phases", &[], "all")?
        .is_empty());
    assert!(!restore(&db, "saved")?);
    assert_eq!(first, 4);
    assert_eq!(version(&db, "phase")?, 6);
    Ok(())
}

#[test]
fn restore_of_restore_advances_phase_version_again() -> anyhow::Result<()> {
    let db = new_db()?;
    create_phase(&db)?;
    snapshot(&db, "saved")?;
    update(&db, 1)?;
    update(&db, 2)?;
    snapshot(&db, "safety")?;
    assert!(!restore(&db, "saved")?);
    let first = version(&db, "phase")?;
    assert!(!restore(&db, "safety")?);
    assert_eq!(first, 4);
    assert_eq!(version(&db, "phase")?, 5);
    Ok(())
}
