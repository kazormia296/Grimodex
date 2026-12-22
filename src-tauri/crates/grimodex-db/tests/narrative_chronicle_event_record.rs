#[path = "../test-support/adapter.rs"]
mod test_support;

use grimodex_db::narrative_extraction::chronicle_event_origin::{
    chronicle_event_origin, chronicle_event_record_comparison, ChronicleEventRecordComparison,
    EventDateFields,
    ItemComparison::*,
    NotComparableReason::{self, *},
};
use grimodex_db::narrative_extraction::{
    digest_plan, narrative_extraction_append_human_decision, narrative_extraction_apply_commit,
    narrative_extraction_create_run, narrative_extraction_prepare_commit,
    narrative_extraction_redo_commit, narrative_extraction_save_proposal_set,
    narrative_extraction_undo_commit,
};
use grimodex_db::{
    load_narrative_runtime_policy_from_db, set_narrative_runtime_policy, Database,
    SetNarrativeRuntimePolicyInput,
};
use rusqlite::Connection;
use serde_json::{from_value, json, Value};

const CREATE: &str = "chronicle.event.create";
const PATCH: &str = "temporal.event.metadata.patch";

fn apply(db: &Database, run: &str, items: &[(&str, Value)]) -> anyhow::Result<()> {
    let task = format!("task-{run}");
    narrative_extraction_create_run(
        db,
        from_value(json!({
            "runId": run, "projectId": "p1", "surfacePathId": "chronicle.extract",
            "scopeJson": {}, "specJson": {"domain": "chronicle"}, "specDigest": "spec",
            "snapshotDigest": "v1", "tasks": [{"taskId": task, "taskKind": "extract_window"}]
        }))?,
    )?;
    let key = format!("snapshot:{run}");
    let reads = json!([{"inputRef": key, "kind": "snapshot-document", "revisionToken": "v1"}]);
    let mut proposals = Vec::new();
    for (i, (kind, payload)) in items.iter().enumerate() {
        let id = format!("{run}-{i}");
        let mut envelope = json!({
            "schemaVersion": 1, "runId": run, "taskId": task,
            "reconcilerId": "test.record", "reconcilerVersion": "1.0.0",
            "proposalSchemaId": "narrative.test", "proposalSchemaVersion": "1",
            "sourceBasis": [{"sourceKind": "snapshot-document", "sourceKey": key, "revisionToken": "v1"}],
            "evidenceSet": [], "readSet": reads, "readSetDigest": format!("sha256:{}", digest_plan(&reads)),
            "changeKind": "add"
        });
        if payload.get("compensation").is_some() {
            let target: String = db.lock()?.query_row(
                "SELECT id FROM narrative_proposal_applications WHERE applied_entity_id = 'e'",
                [],
                |r| r.get(0),
            )?;
            envelope["changeKind"] = json!("retract");
            envelope["targetProjectionRef"] = json!(target);
        }
        proposals.push(json!({"proposalId": id, "proposalKey": id, "kind": kind,
                              "payloadJson": payload, "reconciliationEnvelope": envelope}));
    }
    let saved = narrative_extraction_save_proposal_set(
        db,
        from_value(json!({
            "runId": run, "projectId": "p1", "proposalSetId": run, "setKind": "chronicle.extract.review@1",
            "proposals": proposals
        }))?,
    )?;
    let mut operations = Vec::new();
    let mut applications = Vec::new();
    for (i, (kind, payload)) in items.iter().enumerate() {
        let proposal = &saved["proposals"][i];
        let id = &proposal["proposalId"];
        let revision = &proposal["revisionId"];
        narrative_extraction_append_human_decision(
            db,
            from_value(json!({
                "runId": run, "projectId": "p1", "proposalId": id, "revisionId": revision, "decision": "approved"
            }))?,
        )?;
        operations.push(
            json!({"kind": kind, "payload": payload, "proposalId": id, "revisionId": revision}),
        );
        applications.push(json!({"proposalId": id, "revisionId": revision}));
    }
    let tail: Option<String> =
        db.lock()?
            .query_row("SELECT max(ordinal) FROM events", [], |r| r.get(0))?;
    let prepared = narrative_extraction_prepare_commit(
        db,
        from_value(json!({
            "runId": run, "projectId": "p1", "proposalSetId": run, "requestId": run,
            "sessionId": "session", "surface": "narrative-extraction", "planDigest": "ignored",
            "expectedTailOrdinal": tail, "operations": operations, "applications": applications
        }))?,
    )?;
    let applied = narrative_extraction_apply_commit(
        db,
        from_value(json!({
            "projectId": "p1", "requestId": run, "sessionId": "session",
            "preparedCommitId": prepared["preparedCommitId"], "expectedVersion": prepared["version"]
        }))?,
    )?;
    assert_eq!(applied["status"], "applied");
    Ok(())
}

fn imported_with(extra: &[(&str, Value)]) -> anyhow::Result<Database> {
    let db = test_support::current_schema_memory()?;
    db.lock()?.execute_batch(
        "INSERT INTO projects (id, title) VALUES ('p1', 'One'), ('p2', 'Two');
         INSERT INTO tree_nodes (id, project_id, node_type, title, sort_order, version)
         VALUES ('s', 'p1', 'scene', 'S', 'a0', 0);
         INSERT INTO codex_entries (id, project_id, type, name, version, created_at, updated_at)
         VALUES ('a','p1','character','A',0,'t','t'), ('b','p1','character','B',0,'t','t'),
                ('c','p1','character','C',0,'t','t');",
    )?;
    set_narrative_runtime_policy(
        &db,
        SetNarrativeRuntimePolicyInput {
            expected_version: load_narrative_runtime_policy_from_db(&db)?.version,
            runtime_mode: "manual-apply".into(),
            maintenance_enabled: false,
            generic_import_enabled: false,
            background_ai_enabled: false,
        },
    )?;
    let mut items = vec![(
        CREATE,
        json!({
            "eventId": "e", "title": "Event", "placement": {"mode": "append-tail"},
            "startTime": 3, "startGranularity": "day", "precision": "exact",
            "participants": ["c", "a"], "evidenceSceneLinks": [{"sceneId": "s", "expectedSceneVersion": 0}]
        }),
    )];
    items.extend_from_slice(extra);
    apply(&db, "import", &items)?;
    Ok(db)
}

fn imported() -> anyhow::Result<Database> {
    imported_with(&[])
}

fn compare(conn: &Connection) -> ChronicleEventRecordComparison {
    chronicle_event_record_comparison(conn, "p1", "e")
        .unwrap()
        .unwrap()
}

fn date(day: i64) -> EventDateFields {
    EventDateFields {
        start_time: Some(day),
        start_minute: None,
        start_granularity: "day".into(),
        end_time: None,
        end_minute: None,
        end_granularity: "none".into(),
        precision: "exact".into(),
    }
}

fn unchanged() -> ChronicleEventRecordComparison {
    ChronicleEventRecordComparison {
        title: Same {
            value: "Event".into(),
        },
        date: Same { value: date(3) },
        participant_ids: Same {
            value: vec!["a".into(), "c".into()],
        },
        scene_ids: Same {
            value: vec!["s".into()],
        },
    }
}

fn unavailable(conn: &Connection, reason: NotComparableReason) {
    assert_eq!(
        compare(conn),
        ChronicleEventRecordComparison {
            date: NotComparable { reason },
            participant_ids: NotComparable { reason },
            scene_ids: NotComparable { reason },
            ..unchanged()
        }
    );
}

/// Store `raw` JSON in the journal's `$.extra`. It must reach the stored text verbatim and leave
/// valid JSON, so an unreadable record comes from the surrogate scan and not from a broken journal.
fn set_extra(conn: &Connection, raw: &str) -> anyhow::Result<()> {
    conn.execute(
        "UPDATE narrative_commit_journals SET after_json = json_set(after_json, '$.extra', json(?1))",
        [raw],
    )?;
    let stored: bool = conn.query_row(
        "SELECT json_valid(after_json) AND instr(after_json, ?1) > 0
           FROM narrative_commit_journals",
        [raw],
        |row| row.get(0),
    )?;
    assert!(stored, "{raw} must be stored verbatim in valid JSON");
    Ok(())
}

/// The JSON type of the journal's `after_json` at `path`, or None when the path does not exist.
fn journal_type(conn: &Connection, path: &str) -> anyhow::Result<Option<String>> {
    Ok(conn.query_row(
        "SELECT json_type(after_json, ?1) FROM narrative_commit_journals",
        [path],
        |row| row.get(0),
    )?)
}

/// Replace the existing value at `path` in the journal with the raw JSON text `raw`, and check
/// that it now has the JSON type `kind`. `json_set` would quietly create a misspelled path.
fn set_record(conn: &Connection, path: &str, raw: &str, kind: &str) -> anyhow::Result<()> {
    assert!(
        journal_type(conn, path)?.is_some(),
        "{path} must already exist"
    );
    conn.execute(
        "UPDATE narrative_commit_journals SET after_json = json_set(after_json, ?1, json(?2))",
        [path, raw],
    )?;
    assert_eq!(
        journal_type(conn, path)?.as_deref(),
        Some(kind),
        "{path} must hold {raw}"
    );
    Ok(())
}

/// Undo (or redo) the import commit with the product's own replay functions. Returns the status
/// the receipt reports. Do not hold the database lock across this call.
fn replay(db: &Database, redo: bool) -> anyhow::Result<String> {
    let commit: String = db.lock()?.query_row(
        "SELECT commit_id FROM narrative_commit_journals",
        [],
        |row| row.get(0),
    )?;
    let request = if redo { "redo" } else { "undo" };
    let payload = from_value(json!({
        "projectId": "p1", "sessionId": "session", "commitId": commit, "requestId": request
    }))?;
    let receipt = if redo {
        narrative_extraction_redo_commit(db, payload)?
    } else {
        narrative_extraction_undo_commit(db, payload)?
    };
    Ok(receipt["status"].as_str().unwrap_or_default().to_owned())
}

/// The version that the journal's creation snapshot records for the event.
fn recorded_version(conn: &Connection) -> anyhow::Result<i64> {
    Ok(conn.query_row(
        "SELECT json_extract(after_json, '$.entities[0].snapshot.eventData.version')
           FROM narrative_commit_journals",
        [],
        |row| row.get(0),
    )?)
}

#[test]
fn r1_same_as_imported() -> anyhow::Result<()> {
    let db = imported()?;
    let conn = db.lock()?;
    let commit: String =
        conn.query_row("SELECT commit_id FROM narrative_commit_journals", [], |r| {
            r.get(0)
        })?;
    assert_eq!(
        chronicle_event_origin(&conn, "p1", "e")?.unwrap().commit_id,
        commit
    );
    conn.execute_batch("PRAGMA query_only = ON")?;
    assert_eq!(compare(&conn), unchanged());
    Ok(())
}

#[test]
fn latest_journal_is_scoped_to_project_and_commit() -> anyhow::Result<()> {
    let db = imported()?;
    let conn = db.lock()?;
    conn.execute_batch(
        "UPDATE narrative_commit_journals SET created_at = '2';
        INSERT INTO narrative_commit_journals (id, commit_id, project_id, created_at)
        SELECT 'older', commit_id, project_id, '1' FROM narrative_commit_journals
        UNION ALL SELECT 'other-project', commit_id, 'p2', '4' FROM narrative_commit_journals
        UNION ALL SELECT 'other-commit', 'other', project_id, '5' FROM narrative_commit_journals;",
    )?;
    assert_eq!(compare(&conn), unchanged());
    conn.execute(
        "UPDATE narrative_commit_journals SET created_at = '3' WHERE id = 'older'",
        [],
    )?;
    unavailable(&conn, RecordUnreadable);
    Ok(())
}

#[test]
fn r2_date_changed() -> anyhow::Result<()> {
    let db = imported()?;
    let conn = db.lock()?;
    conn.execute("UPDATE events SET start_time = 4", [])?;
    assert_eq!(
        compare(&conn),
        ChronicleEventRecordComparison {
            date: Changed {
                then: date(3),
                now: date(4)
            },
            ..unchanged()
        }
    );
    Ok(())
}

#[test]
fn r2b_record_date_fields_are_read_from_their_own_keys() -> anyhow::Result<()> {
    let db = imported()?;
    let conn = db.lock()?;
    // Minutes that differ (30 and 45) and an end time, so a swapped or ignored key shows up.
    conn.execute_batch(
        "UPDATE events SET start_minute = 30, start_granularity = 'time', end_time = 4,
                end_minute = 45, end_granularity = 'time';
        UPDATE narrative_commit_journals SET after_json = json_set(after_json,
          '$.entities[0].snapshot.eventData.startMinute', 30,
          '$.entities[0].snapshot.eventData.startGranularity', 'time',
          '$.entities[0].snapshot.eventData.endTime', 4,
          '$.entities[0].snapshot.eventData.endMinute', 45,
          '$.entities[0].snapshot.eventData.endGranularity', 'time');",
    )?;
    assert_eq!(
        compare(&conn),
        ChronicleEventRecordComparison {
            date: Same {
                value: EventDateFields {
                    start_minute: Some(30),
                    start_granularity: "time".into(),
                    end_time: Some(4),
                    end_minute: Some(45),
                    end_granularity: "time".into(),
                    ..date(3)
                }
            },
            ..unchanged()
        }
    );
    Ok(())
}

#[test]
fn all_date_components_include_nulls_and_precision() -> anyhow::Result<()> {
    let db = imported()?;
    let conn = db.lock()?;
    conn.execute(
        "UPDATE events SET start_minute = 0, start_granularity = 'time', end_time = 4,
                  end_minute = 15, end_granularity = 'time', precision = 'approx'",
        [],
    )?;
    assert_eq!(
        compare(&conn).date,
        Changed {
            then: date(3),
            now: EventDateFields {
                start_minute: Some(0),
                start_granularity: "time".into(),
                end_time: Some(4),
                end_minute: Some(15),
                end_granularity: "time".into(),
                precision: "approx".into(),
                ..date(3)
            }
        }
    );
    Ok(())
}

#[test]
fn r3_added_participant() -> anyhow::Result<()> {
    let db = imported()?;
    let conn = db.lock()?;
    conn.execute(
        "INSERT INTO event_participants (event_id, codex_entry_id) VALUES ('e', 'b')",
        [],
    )?;
    assert_eq!(
        compare(&conn).participant_ids,
        Changed {
            then: vec!["a".into(), "c".into()],
            now: vec!["a".into(), "b".into(), "c".into()]
        }
    );
    Ok(())
}

#[test]
fn r3b_participant_order_is_irrelevant() -> anyhow::Result<()> {
    let db = imported()?;
    let conn = db.lock()?;
    // The production snapshot already sorts the IDs. Exercise an unsorted record too.
    conn.execute_batch("DELETE FROM event_participants;
        INSERT INTO event_participants (event_id, codex_entry_id) VALUES ('e','a'), ('e','c');
        UPDATE narrative_commit_journals SET after_json = json_set(after_json,
          '$.entities[0].snapshot.participants', json_array(json_object('codexEntryId','c'), json_object('codexEntryId','a')));")?;
    assert_eq!(compare(&conn), unchanged());
    Ok(())
}

#[test]
fn r3c_duplicate_participants_and_scenes_count_once() -> anyhow::Result<()> {
    let db = imported()?;
    let conn = db.lock()?;
    // Adjacent duplicates in the record: participants a, a, c and scenes s, s.
    conn.execute_batch(
        "UPDATE narrative_commit_journals SET after_json = json_set(after_json,
          '$.entities[0].snapshot.participants', json_array(json_object('codexEntryId','a'),
            json_object('codexEntryId','a'), json_object('codexEntryId','c')),
          '$.entities[0].snapshot.sceneLinks', json_array(json_object('sceneId','s'),
            json_object('sceneId','s')));",
    )?;
    assert_eq!(compare(&conn), unchanged());
    Ok(())
}

#[test]
fn r4_removed_scene() -> anyhow::Result<()> {
    let db = imported()?;
    let conn = db.lock()?;
    conn.execute("DELETE FROM scene_events", [])?;
    assert_eq!(
        compare(&conn).scene_ids,
        Changed {
            then: vec!["s".into()],
            now: vec![]
        }
    );
    Ok(())
}

#[test]
fn r4b_scene_order_is_irrelevant() -> anyhow::Result<()> {
    let db = imported()?;
    let conn = db.lock()?;
    // Scene "r" sorts before "s" in the current rows, while the record lists "s" first.
    conn.execute_batch(
        "INSERT INTO tree_nodes (id, project_id, node_type, title, sort_order, version)
         VALUES ('r', 'p1', 'scene', 'R', 'a1', 0);
        INSERT INTO scene_events (scene_id, event_id, incarnation_token) VALUES ('r', 'e', 'x');
        UPDATE narrative_commit_journals SET after_json = json_set(after_json,
          '$.entities[0].snapshot.sceneLinks',
          json_array(json_object('sceneId','s'), json_object('sceneId','r')));",
    )?;
    assert_eq!(
        compare(&conn),
        ChronicleEventRecordComparison {
            scene_ids: Same {
                value: vec!["r".into(), "s".into()]
            },
            ..unchanged()
        }
    );
    Ok(())
}

#[test]
fn r5_title_comes_from_revision() -> anyhow::Result<()> {
    let db = imported()?;
    let conn = db.lock()?;
    conn.execute_batch("UPDATE events SET title = 'Now';
        UPDATE narrative_commit_journals SET after_json = json_set(after_json, '$.entities[0].snapshot.eventData.title', 'Other');")?;
    assert_eq!(
        compare(&conn).title,
        Changed {
            then: "Event".into(),
            now: "Now".into()
        }
    );
    Ok(())
}

#[test]
fn r6_last_patch_in_same_commit_supplies_only_dates() -> anyhow::Result<()> {
    let db = imported_with(&[(
        PATCH,
        json!({"eventId":"e", "baseVersion":1,
        "startTime":5, "startGranularity":"day", "precision":"exact"}),
    )])?;
    let conn = db.lock()?;
    let expected = ChronicleEventRecordComparison {
        date: Same { value: date(5) },
        ..unchanged()
    };
    assert_eq!(compare(&conn), expected);
    // A patch is not a create. Also guard against a different kind's create with the same ID.
    conn.execute_batch(
        "UPDATE narrative_commit_journals SET after_json = json_set(after_json,
        '$.entities[2]', json_extract(after_json, '$.entities[1]'),
        '$.entities[1].snapshot.startTime', 4,
        '$.entities[3]', json_object('entityKind','other','entityId','e','opKind','create'));",
    )?;
    assert_eq!(compare(&conn), expected);
    Ok(())
}

#[test]
fn r6b_unreadable_patch_date_does_not_fall_back_to_creation() -> anyhow::Result<()> {
    let db = imported_with(&[(
        PATCH,
        json!({"eventId":"e", "baseVersion":1,
        "startTime":5, "startGranularity":"day", "precision":"exact"}),
    )])?;
    let conn = db.lock()?;
    let operation: String = conn.query_row(
        "SELECT json_extract(after_json, '$.entities[1].opKind') FROM narrative_commit_journals",
        [],
        |row| row.get(0),
    )?;
    assert_eq!(operation, "patch");
    // The creation still holds a readable date (3). It must not stand in for the patch's date.
    set_record(
        &conn,
        "$.entities[1].snapshot.startTime",
        r#""bad""#,
        "text",
    )?;
    assert_eq!(
        compare(&conn),
        ChronicleEventRecordComparison {
            date: NotComparable {
                reason: MissingField
            },
            ..unchanged()
        }
    );
    Ok(())
}

#[test]
fn r7_missing_journal_has_no_record_but_still_has_revision_title() -> anyhow::Result<()> {
    let db = imported()?;
    let conn = db.lock()?;
    conn.execute("DELETE FROM narrative_commit_journals", [])?;
    unavailable(&conn, NoRecord);
    Ok(())
}

#[test]
fn r8_other_event_is_not_a_record() -> anyhow::Result<()> {
    let db = imported()?;
    let conn = db.lock()?;
    conn.execute("UPDATE narrative_commit_journals SET after_json = json_set(after_json, '$.entities[0].entityId','other')", [])?;
    unavailable(&conn, NoRecord);
    Ok(())
}

#[test]
fn r8b_entities_that_are_not_an_array_have_no_record() -> anyhow::Result<()> {
    let db = imported()?;
    let conn = db.lock()?;
    let creation: String = conn.query_row(
        "SELECT json_extract(after_json, '$.entities[0]') FROM narrative_commit_journals",
        [],
        |row| row.get(0),
    )?;
    // The real creation, but under the text key "0" of an object: not an array position.
    set_record(
        &conn,
        "$.entities",
        &format!(r#"{{"0":{creation}}}"#),
        "object",
    )?;
    unavailable(&conn, NoRecord);
    set_record(&conn, "$.entities", r#""text""#, "text")?;
    unavailable(&conn, NoRecord);
    Ok(())
}

#[test]
fn r8c_entities_that_are_not_objects_have_no_record() -> anyhow::Result<()> {
    let db = imported()?;
    let conn = db.lock()?;
    for (element, kind) in [("1", "integer"), ("null", "null"), (r#""text""#, "text")] {
        set_record(&conn, "$.entities", &format!("[{element}]"), "array")?;
        assert_eq!(journal_type(&conn, "$.entities[0]")?.as_deref(), Some(kind));
        unavailable(&conn, NoRecord);
    }
    Ok(())
}

#[test]
fn r8d_numeric_entity_id_is_not_the_event() -> anyhow::Result<()> {
    let db = imported()?;
    let conn = db.lock()?;
    set_record(&conn, "$.entities[0].entityId", "5", "integer")?;
    unavailable(&conn, NoRecord);
    Ok(())
}

#[test]
fn r9_unreadable_journal() -> anyhow::Result<()> {
    let db = imported()?;
    let conn = db.lock()?;
    for bad in [Some("not json"), None] {
        conn.execute(
            "UPDATE narrative_commit_journals SET after_json = ?1",
            [bad],
        )?;
        unavailable(&conn, RecordUnreadable);
    }
    Ok(())
}

#[test]
fn r9b_blob_journal_is_unreadable() -> anyhow::Result<()> {
    let db = imported()?;
    let conn = db.lock()?;
    // The bytes of a valid journal, stored as a BLOB instead of text.
    conn.execute(
        "UPDATE narrative_commit_journals SET after_json = CAST(after_json AS BLOB)",
        [],
    )?;
    let (storage, valid_text): (String, bool) = conn.query_row(
        "SELECT typeof(after_json), json_valid(CAST(after_json AS TEXT))
           FROM narrative_commit_journals",
        [],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    assert_eq!((storage.as_str(), valid_text), ("blob", true));
    unavailable(&conn, RecordUnreadable);
    Ok(())
}

#[test]
fn r10_lone_surrogate_anywhere_invalidates_journal() -> anyhow::Result<()> {
    let db = imported()?;
    let conn = db.lock()?;
    conn.execute(r#"UPDATE narrative_commit_journals SET after_json = json_set(after_json, '$.extra', json('"\ud800"'))"#, [])?;
    unavailable(&conn, RecordUnreadable);
    conn.execute(r#"UPDATE narrative_commit_journals SET after_json = json_set(after_json, '$.extra', json('"\ud800\udc00\ufffd"'))"#, [])?;
    assert_eq!(compare(&conn), unchanged());
    Ok(())
}

#[test]
fn r10b_nested_or_low_surrogates_invalidate_journal() -> anyhow::Result<()> {
    let db = imported()?;
    let conn = db.lock()?;
    for bad in [
        r#"{"deep":[{"x":"\udc00"}]}"#, // nested lone low surrogate
        r#"{"deep":{"\ud800":1}}"#,     // nested key with a lone high surrogate
        r#""\uD800""#,                  // upper-case hex digits
        r#""\udc00\ud800""#,            // a pair in reverse order
        r#""\ud800x""#,                 // high surrogate followed by a non-low character
    ] {
        set_extra(&conn, bad)?;
        unavailable(&conn, RecordUnreadable);
    }
    Ok(())
}

#[test]
fn r10c_nested_valid_pair_and_escaped_backslash_are_readable() -> anyhow::Result<()> {
    let db = imported()?;
    let conn = db.lock()?;
    // Both escapes match the surrogate scan, but neither one is a lone surrogate.
    set_extra(&conn, r#"{"deep":[{"x":"\ud83d\ude00","y":"\\ud800"}]}"#)?;
    assert_eq!(compare(&conn), unchanged());
    Ok(())
}

#[test]
fn r11_duplicate_create_is_ambiguous() -> anyhow::Result<()> {
    let db = imported()?;
    let conn = db.lock()?;
    conn.execute("UPDATE narrative_commit_journals SET after_json = json_insert(after_json, '$.entities[#]', json_extract(after_json, '$.entities[0]'))", [])?;
    unavailable(&conn, AmbiguousRecord);
    Ok(())
}

#[test]
fn r12_missing_field_is_not_null() -> anyhow::Result<()> {
    let db = imported()?;
    let conn = db.lock()?;
    conn.execute("UPDATE narrative_commit_journals SET after_json = json_remove(after_json, '$.entities[0].snapshot.eventData.endMinute')", [])?;
    assert_eq!(
        compare(&conn),
        ChronicleEventRecordComparison {
            date: NotComparable {
                reason: MissingField
            },
            ..unchanged()
        }
    );
    conn.execute_batch("UPDATE narrative_commit_journals SET after_json = json_set(json_remove(after_json,
        '$.entities[0].snapshot.sceneLinks'), '$.entities[0].snapshot.participants', 'bad');
        INSERT INTO narrative_proposal_applications
            (id, commit_id, proposal_id, revision_id, applied_entity_kind, applied_entity_id, created_at)
        SELECT 'older', commit_id, proposal_id, 'missing', 'event', 'e', '1' FROM narrative_proposal_applications;")?;
    let result = compare(&conn);
    assert_eq!(
        result.title,
        NotComparable {
            reason: NoTitleInRecord
        }
    );
    assert_eq!(
        result.participant_ids,
        NotComparable {
            reason: MissingField
        }
    );
    assert_eq!(
        result.scene_ids,
        NotComparable {
            reason: MissingField
        }
    );
    Ok(())
}

#[test]
fn r12b_mistyped_date_field_is_missing_not_changed() -> anyhow::Result<()> {
    // Where the record needs an integer or a text: a string, a fraction and a null.
    for (key, raw, kind) in [
        ("startTime", r#""3""#, "text"),
        ("startTime", "3.5", "real"),
        ("startGranularity", "null", "null"),
    ] {
        let db = imported()?;
        let conn = db.lock()?;
        let path = format!("$.entities[0].snapshot.eventData.{key}");
        set_record(&conn, &path, raw, kind)?;
        assert_eq!(
            compare(&conn),
            ChronicleEventRecordComparison {
                date: NotComparable {
                    reason: MissingField
                },
                ..unchanged()
            },
            "{key} = {raw}"
        );
    }
    Ok(())
}

#[test]
fn r13_private_fields_are_irrelevant() -> anyhow::Result<()> {
    let db = imported()?;
    let conn = db.lock()?;
    conn.execute(
        "UPDATE events SET secret = 1, note = 'n', detail = '{}', reveal_scene_id = 's'",
        [],
    )?;
    assert_eq!(compare(&conn), unchanged());
    Ok(())
}

#[test]
fn r13b_record_note_detail_secret_and_reveal_scene_are_not_compared() -> anyhow::Result<()> {
    let db = imported()?;
    let conn = db.lock()?;
    // The current row keeps its defaults, so reading any of these would show as a difference.
    for (key, raw, kind) in [
        ("note", r#""n""#, "text"),
        ("detail", r#""{}""#, "text"),
        ("secret", "1", "integer"),
        ("revealSceneId", r#""s""#, "text"),
    ] {
        let path = format!("$.entities[0].snapshot.eventData.{key}");
        set_record(&conn, &path, raw, kind)?;
    }
    assert_eq!(compare(&conn), unchanged());
    Ok(())
}

#[test]
fn r14_scene_link_incarnation_is_irrelevant() -> anyhow::Result<()> {
    let db = imported()?;
    let conn = db.lock()?;
    assert_eq!(conn.execute("UPDATE scene_events SET incarnation_token = 'different' WHERE incarnation_token <> 'different'", [])?, 1);
    assert_eq!(compare(&conn), unchanged());
    Ok(())
}

#[test]
fn r15_participant_role_is_irrelevant() -> anyhow::Result<()> {
    let db = imported()?;
    let conn = db.lock()?;
    conn.execute("UPDATE event_participants SET role = 'different'", [])?;
    assert_eq!(compare(&conn), unchanged());
    Ok(())
}

#[test]
fn r16_primary_lane_is_not_a_participant() -> anyhow::Result<()> {
    let db = imported()?;
    let conn = db.lock()?;
    conn.execute("UPDATE events SET primary_codex_id = 'b'", [])?;
    assert_eq!(compare(&conn), unchanged());
    Ok(())
}

#[test]
fn r17_other_project_has_no_comparison() -> anyhow::Result<()> {
    let db = imported()?;
    let conn = db.lock()?;
    assert!(chronicle_event_record_comparison(&conn, "p2", "e")?.is_none());
    conn.execute("UPDATE events SET project_id = 'p2'", [])?;
    assert!(chronicle_event_record_comparison(&conn, "p1", "e")?.is_none());
    Ok(())
}

#[test]
fn r18_missing_event_has_no_comparison() -> anyhow::Result<()> {
    let db = imported()?;
    let conn = db.lock()?;
    conn.execute("DELETE FROM events", [])?;
    assert!(chronicle_event_origin(&conn, "p1", "e")?.is_some());
    assert!(chronicle_event_record_comparison(&conn, "p1", "e")?.is_none());
    Ok(())
}

#[test]
fn r19_manual_and_compensated_events_have_no_comparison() -> anyhow::Result<()> {
    let db = imported()?;
    apply(
        &db,
        "retract",
        &[(
            CREATE,
            json!({
                "eventId": "retraction", "title": "Retract", "placement": {"mode": "append-tail"},
                "startTime": 3, "startGranularity": "day", "precision": "exact",
                "compensation": {"strategy":"chronicle.event.retract", "targetEntityId":"e"}
            }),
        )],
    )?;
    let conn = db.lock()?;
    conn.execute(
        "INSERT INTO events (id, project_id) VALUES ('manual', 'p1')",
        [],
    )?;
    for event in ["manual", "e", "retraction"] {
        assert!(chronicle_event_record_comparison(&conn, "p1", event)?.is_none());
    }
    Ok(())
}

#[test]
fn undone_commit_still_has_its_origin() -> anyhow::Result<()> {
    let db = imported()?;
    assert_eq!(replay(&db, false)?, "undone");
    let conn = db.lock()?;
    let (commit, status): (String, String) = conn.query_row(
        "SELECT id, status FROM narrative_apply_commits",
        [],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    // The origin does not look at the commit's state.
    assert_eq!(status, "undone");
    let origin =
        chronicle_event_origin(&conn, "p1", "e")?.expect("the undone commit is still the origin");
    assert_eq!(origin.commit_id, commit);
    assert_eq!(origin.title.as_deref(), Some("Event"));
    Ok(())
}

#[test]
fn undone_creation_has_origin_but_no_comparison() -> anyhow::Result<()> {
    let db = imported()?;
    assert_eq!(replay(&db, false)?, "undone");
    let conn = db.lock()?;
    let events: i64 = conn.query_row("SELECT count(*) FROM events WHERE id = 'e'", [], |row| {
        row.get(0)
    })?;
    assert_eq!(events, 0);
    assert!(chronicle_event_origin(&conn, "p1", "e")?.is_some());
    assert!(chronicle_event_record_comparison(&conn, "p1", "e")?.is_none());
    Ok(())
}

#[test]
fn redone_record_is_the_replay_and_compares_same() -> anyhow::Result<()> {
    let db = imported()?;
    let created = recorded_version(&*db.lock()?)?;
    assert_eq!(replay(&db, false)?, "undone");
    assert_eq!(replay(&db, true)?, "redone");
    let conn = db.lock()?;
    assert_eq!(compare(&conn), unchanged());
    // The replay wrote a new event version, and its snapshot replaced the record's.
    let live: i64 = conn.query_row("SELECT version FROM events WHERE id = 'e'", [], |row| {
        row.get(0)
    })?;
    assert_ne!(live, created);
    assert_eq!(recorded_version(&conn)?, live);
    Ok(())
}

#[test]
fn text_start_time_in_current_row_fails_the_comparison() -> anyhow::Result<()> {
    let db = imported()?;
    let conn = db.lock()?;
    conn.execute("UPDATE events SET start_time = 'abc'", [])?;
    let storage: String = conn.query_row("SELECT typeof(start_time) FROM events", [], |row| {
        row.get(0)
    })?;
    assert_eq!(storage, "text");
    assert!(chronicle_event_record_comparison(&conn, "p1", "e").is_err());
    Ok(())
}

#[test]
fn blob_revision_id_in_application_row_fails_the_origin_read() -> anyhow::Result<()> {
    let db = imported()?;
    let conn = db.lock()?;
    // Applications cannot be updated, so add an older one whose revision ID is a BLOB.
    conn.execute_batch(
        "INSERT INTO narrative_proposal_applications
            (id, commit_id, proposal_id, revision_id, applied_entity_kind, applied_entity_id, created_at)
         SELECT 'older', commit_id, proposal_id, X'6d', 'event', 'e', '1'
           FROM narrative_proposal_applications;",
    )?;
    let storage: String = conn.query_row(
        "SELECT typeof(revision_id) FROM narrative_proposal_applications WHERE id = 'older'",
        [],
        |row| row.get(0),
    )?;
    assert_eq!(storage, "blob");
    assert!(chronicle_event_origin(&conn, "p1", "e").is_err());
    assert!(chronicle_event_record_comparison(&conn, "p1", "e").is_err());
    Ok(())
}
