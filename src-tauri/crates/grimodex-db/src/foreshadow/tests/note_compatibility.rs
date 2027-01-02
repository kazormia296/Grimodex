use super::*;
use crate::agent_writes::{agent_undo_journal_impl, AgentUndoJournalPayload};
use crate::change_events::with_renderer_authority_context;

const PROJECT: &str = "project";
const ROOT: &str = "foreshadow";

fn fixture(setup_node: &str, payoff_node: &str) -> anyhow::Result<Database> {
    let db = test_db();
    db.with_conn(|conn| {
        conn.execute_batch(
            "INSERT INTO projects (id, title) VALUES ('project', 'Story'), ('other', 'Other');
             INSERT INTO tree_nodes (id, project_id, node_type, title, sort_order) VALUES
                ('scene', 'project', 'scene', 'Scene', 'a0'),
                ('note', 'project', 'note', 'Note', 'a1'),
                ('second-note', 'project', 'note', 'Second note', 'a2'),
                ('folder', 'project', 'folder', 'Folder', 'a3'),
                ('foreign-note', 'other', 'note', 'Foreign note', 'a0');",
        )?;
        if setup_node == "missing" || payoff_node == "missing" {
            conn.pragma_update(None, "foreign_keys", false)?;
        }
        conn.execute(
            "INSERT INTO foreshadows (id, project_id, title, payoff_scene_id, payoff_from_pos,
                payoff_to_pos, secret, created_at, updated_at)
             VALUES ('foreshadow', 'project', 'Original', ?1, 6, 9, 0, 1, 1)",
            [payoff_node],
        )?;
        conn.execute(
            "INSERT INTO foreshadow_setups (id, foreshadow_id, scene_id, from_pos, to_pos,
                kind, semantic_key, created_at, updated_at)
             VALUES ('setup', 'foreshadow', ?1, 1, 4, 'designated_existing',
                'foreshadow|' || ?1 || '|1|4', 1, 1)",
            [setup_node],
        )?;
        // Match the v12 migration's primary payoff, including its semantic key.
        conn.execute_batch(
            "INSERT INTO foreshadow_payoffs (id, foreshadow_id, scene_id, from_pos, to_pos,
                role, confirmed, is_primary, attribution, ai_rationale, is_orphan,
                evidence_anchor_id, semantic_key, created_at, updated_at)
             SELECT 'legacy-payoff:' || id, id, payoff_scene_id, payoff_from_pos, payoff_to_pos,
                'unspecified', payoff_confirmed, 1, 'human', NULL, 0, NULL,
                id || '|' || payoff_scene_id || '|' || COALESCE(payoff_from_pos, '') || '|' || COALESCE(payoff_to_pos, ''),
                created_at, updated_at FROM foreshadows;",
        )?;
        conn.pragma_update(None, "foreign_keys", true)?;
        Ok(())
    })?;
    Ok(db)
}

#[test]
fn scene_context_includes_only_ai_visible_setup_titles() -> anyhow::Result<()> {
    for (node, mode, visible) in [
        ("note", None, true),
        ("note", Some("always"), true),
        ("note", Some("mentioned"), true),
        ("note", Some("suppress"), true),
        ("note", Some("hidden"), false),
        ("note", Some("unknown"), false),
        ("scene", Some("hidden"), true),
    ] {
        let db = fixture(node, "second-note")?;
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE tree_nodes SET context_mode = ?1 WHERE id = ?2",
                rusqlite::params![mode, node],
            )?;
            Ok(())
        })?;
        let context = get_scene_context(&db, "second-note".into())?;
        assert_eq!(context.setup_scene_rows.len(), usize::from(visible));
        assert_eq!(context.payoffs.len(), usize::from(visible));
    }
    Ok(())
}

fn renderer_write(
    version: i64,
    fields: Value,
    write: impl FnOnce(Value, RendererCanonicalWriteContext) -> anyhow::Result<Value>,
) -> anyhow::Result<Value> {
    let mut payload = serde_json::to_value(test_write_context())?;
    payload["projectId"] = json!(PROJECT);
    payload["baseVersion"] = json!(version);
    payload["authorityRoute"] = json!("human-direct");
    payload["caller"] = json!("human-ui");
    payload["controls"] = json!([
        "runtime-policy",
        "actor-context",
        "typed-writer",
        "occ",
        "change-event",
        "change-feed"
    ]);
    payload
        .as_object_mut()
        .unwrap()
        .extend(fields.as_object().unwrap().clone());
    let context: RendererCanonicalWriteContext = serde_json::from_value(payload.clone())?;
    with_renderer_authority_context(serde_json::to_value(&context)?, || write(payload, context))
}

fn edit(db: &Database, version: i64, patch: Value) -> anyhow::Result<Value> {
    renderer_write(version, patch, |payload, context| {
        update_with_renderer_authority(
            db,
            ROOT.into(),
            serde_json::from_value(payload)?,
            Some(context),
        )
    })
}

fn remove(db: &Database, version: i64) -> anyhow::Result<Value> {
    renderer_write(version, json!({ "id": ROOT }), |payload, context| {
        delete_with_renderer_authority(db, serde_json::from_value(payload)?, Some(context))
    })
}

fn set_scene_type(db: &Database, node_type: &str) -> anyhow::Result<()> {
    db.with_conn(|conn| {
        conn.execute(
            "UPDATE tree_nodes SET node_type = ?1 WHERE id = 'scene'",
            [node_type],
        )?;
        Ok(())
    })
}

fn snapshot(db: &Database) -> Value {
    db.with_conn(|conn| load_canonical_foreshadow_snapshot_in_tx(conn, PROJECT, ROOT))
        .unwrap()
}

fn version(snapshot: &Value) -> i64 {
    snapshot["version"].as_i64().unwrap()
}

fn assert_deleted(db: &Database, receipt: &Value, before: &Value) -> anyhow::Result<()> {
    assert_eq!(table_count(db, "foreshadows"), 0);
    assert_eq!(table_count(db, "foreshadow_setups"), 0);
    assert_eq!(table_count(db, "foreshadow_payoffs"), 0);
    let saved: String = db.with_conn(|conn| {
        Ok(conn.query_row(
            "SELECT before_json FROM undo_journal WHERE id = ?1 AND op_kind = 'delete'",
            [receipt["undoJournalId"].as_str().unwrap()],
            |row| row.get(0),
        )?)
    })?;
    assert_eq!(serde_json::from_str::<Value>(&saved)?, *before);
    Ok(())
}

#[test]
fn edits_and_deletes_legacy_note_foreshadows() -> anyhow::Result<()> {
    for (setup_node, payoff_node) in [
        ("note", "scene"),
        ("scene", "note"),
        ("note", "note"),
        ("scene", "scene"),
    ] {
        let db = fixture(setup_node, payoff_node)?;
        let mut expected = snapshot(&db);
        for (patch, field, value) in [
            (json!({ "title": "Renamed" }), "title", json!("Renamed")),
            (
                json!({ "intent": "New intent" }),
                "intent",
                json!("New intent"),
            ),
            (json!({ "notes": "New notes" }), "notes", json!("New notes")),
            (json!({ "abandoned": true }), "abandoned", json!(1)),
            (json!({ "abandoned": false }), "abandoned", json!(0)),
            (
                json!({ "payoffConfirmed": true }),
                "payoffConfirmed",
                json!(1),
            ),
            (
                json!({ "payoffConfirmed": false }),
                "payoffConfirmed",
                json!(0),
            ),
            (
                json!({ "title": "Same position", "payoffSceneId": payoff_node,
                "payoffFromPos": 6, "payoffToPos": 9 }),
                "title",
                json!("Same position"),
            ),
        ] {
            edit(&db, version(&expected), patch)?;
            expected["version"] = json!(version(&expected) + 1);
            expected[field] = value;
            // A change to the root payoff (confirmed, scene, or range) drops the
            // migrated legacy-payoff child row, so the child is gone from here on.
            if field == "payoffConfirmed" {
                expected["payoffs"] = json!([]);
            }
            assert_eq!(
                snapshot(&db),
                expected,
                "{setup_node}/{payoff_node} {field}"
            );
        }

        if setup_node == "scene" && payoff_node == "scene" {
            edit(&db, version(&expected), json!({ "payoffFromPos": 7 }))?;
            expected["version"] = json!(version(&expected) + 1);
            expected["payoffFromPos"] = json!(7);
            expected["payoffs"] = json!([]);
            assert_eq!(snapshot(&db), expected);
        }
        let receipt = remove(&db, version(&expected))?;
        assert_deleted(&db, &receipt, &expected)?;
    }
    Ok(())
}

#[test]
fn deletes_note_foreshadow_after_clearing_root_payoff() -> anyhow::Result<()> {
    let db = fixture("scene", "note")?;
    let mut expected = snapshot(&db);
    edit(
        &db,
        0,
        json!({ "payoffSceneId": null, "payoffFromPos": null, "payoffToPos": null }),
    )?;
    expected["version"] = json!(1);
    expected["payoffSceneId"] = Value::Null;
    expected["payoffFromPos"] = Value::Null;
    expected["payoffToPos"] = Value::Null;
    // Clearing the root payoff drops the migrated legacy-payoff child row.
    expected["payoffs"] = json!([]);
    assert_eq!(snapshot(&db), expected);
    let receipt = remove(&db, 1)?;
    assert_deleted(&db, &receipt, &expected)
}

fn assert_rejected_without_writes(
    db: &Database,
    operation: impl FnOnce() -> anyhow::Result<Value>,
    error_fragment: &str,
) -> anyhow::Result<()> {
    let count = table_count(db, "foreshadows");
    let before = (count != 0).then(|| snapshot(db));
    let changes = db.with_conn(|conn| Ok(conn.total_changes()))?;
    let error = operation().expect_err("foreshadow write must be rejected");
    assert!(error.to_string().contains(error_fragment), "{error:#}");
    assert_eq!(table_count(db, "foreshadows"), count);
    assert_eq!((count != 0).then(|| snapshot(db)), before);
    assert_eq!(db.with_conn(|conn| Ok(conn.total_changes()))?, changes);
    Ok(())
}

#[test]
fn moves_a_payoff_between_notes() -> anyhow::Result<()> {
    for patch in [
        json!({ "payoffFromPos": 7 }),
        json!({ "payoffSceneId": "note", "payoffToPos": 10 }),
        json!({ "payoffFromPos": null, "payoffToPos": null }),
        json!({ "payoffSceneId": "second-note" }),
    ] {
        let db = fixture("scene", "note")?;
        edit(&db, 0, patch)?;
        assert_eq!(version(&snapshot(&db)), 1);
    }
    Ok(())
}

#[test]
fn edits_after_the_payoff_document_is_deleted() -> anyhow::Result<()> {
    let db = fixture("scene", "note")?;
    // The foreign key clears only the id; the range stays behind.
    db.with_conn(|conn| {
        conn.execute("DELETE FROM tree_nodes WHERE id = 'note'", [])?;
        Ok(())
    })?;
    assert_eq!(snapshot(&db)["payoffSceneId"], Value::Null);
    assert_eq!(snapshot(&db)["payoffFromPos"], 6);

    edit(&db, 0, json!({ "title": "Renamed" }))?;
    let after = snapshot(&db);
    assert_eq!(after["title"], "Renamed");
    assert_eq!(after["payoffFromPos"], Value::Null);
    assert_eq!(after["payoffToPos"], Value::Null);
    // The cleared range is part of the recorded state, so the next edit chains.
    edit(&db, 1, json!({ "title": "Renamed again" }))?;

    // A patch that sets a range without a document is still refused.
    let db = fixture("scene", "scene")?;
    assert_rejected_without_writes(
        &db,
        || {
            edit(
                &db,
                0,
                json!({ "payoffSceneId": null, "payoffFromPos": 1, "payoffToPos": 2 }),
            )
        },
        "require a payoff scene",
    )?;
    Ok(())
}

#[test]
fn rejects_invalid_foreshadow_references_without_writing() -> anyhow::Result<()> {
    for node in ["folder", "foreign-note", "missing"] {
        let db = fixture("scene", node)?;
        assert_rejected_without_writes(
            &db,
            || edit(&db, 0, json!({ "title": "Rejected" })),
            "existing same project scene",
        )?;
        let replay_error = format!("foreshadow replay scene '{node}' is not owned");
        assert_rejected_without_writes(&db, || remove(&db, 0), &replay_error)?;

        // Make the root valid so the check must reach the payoff child.
        db.with_conn(|conn| {
            conn.execute("UPDATE foreshadows SET payoff_scene_id = 'scene'", [])?;
            Ok(())
        })?;
        assert_rejected_without_writes(&db, || remove(&db, 0), &replay_error)?;

        let db = fixture(node, "scene")?;
        assert_rejected_without_writes(&db, || remove(&db, 0), &replay_error)?;
    }
    Ok(())
}

fn replay(db: &Database, receipt: &Value, direction: &str) -> anyhow::Result<Value> {
    agent_undo_journal_impl(
        db,
        AgentUndoJournalPayload {
            request_id: uuid::Uuid::new_v4().to_string(),
            project_id: PROJECT.into(),
            session_id: test_write_context().session_id,
            journal_id: receipt["undoJournalId"].as_str().unwrap().into(),
            direction: direction.into(),
            authority_route: "history-replay".into(),
            origin: direction.into(),
            caller: "undo-redo-command".into(),
            controls: [
                "original-transaction",
                "journal-lineage",
                "typed-writer",
                "occ",
                "change-event",
                "change-feed",
            ]
            .map(String::from)
            .to_vec(),
        },
    )
}

#[test]
fn foreshadow_delete_replays_note_locations_and_preserves_feed() -> anyhow::Result<()> {
    for (setup_node, payoff_node, clear_root_payoff) in [
        ("note", "scene", false),
        ("scene", "note", false),
        ("note", "second-note", false),
        ("scene", "note", true),
    ] {
        let db = fixture(setup_node, payoff_node)?;
        let codex_id = insert_codex_entry(&db, PROJECT);
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO foreshadow_codex_links (foreshadow_id, codex_entry_id)
                    VALUES ('foreshadow', ?1)",
                [codex_id],
            )?;
            conn.execute_batch(
                "INSERT INTO foreshadow_setup_payoff_links
                    (foreshadow_id, setup_id, payoff_id, explanation, created_at)
                    VALUES ('foreshadow', 'setup', 'legacy-payoff:foreshadow', 'Related', 1);",
            )?;
            Ok(())
        })?;
        if clear_root_payoff {
            edit(
                &db,
                0,
                json!({ "payoffSceneId": null, "payoffFromPos": null, "payoffToPos": null }),
            )?;
        }

        let before = snapshot(&db);
        let deleted = remove(&db, version(&before))?;
        assert_deleted(&db, &deleted, &before)?;
        assert_feed(&db, &deleted, "delete", Some(&before), None)?;

        let mut restored = before.clone();
        for attempt in 0..2 {
            let undone = replay(&db, &deleted, "undo")?;
            restored["version"] = json!(version(&restored) + 1);
            assert_eq!(snapshot(&db), restored, "{setup_node}/{payoff_node}");
            assert_feed(&db, &undone, "restore", None, Some(&restored))?;
            if attempt == 0 {
                let redone = replay(&db, &deleted, "redo")?;
                assert_deleted(&db, &deleted, &before)?;
                assert_feed(&db, &redone, "delete", Some(&restored), None)?;
            }
        }

        let updated = edit(&db, version(&restored), json!({ "title": "After undo" }))?;
        let after = snapshot(&db);
        assert_eq!(after["title"], "After undo");
        assert_feed(&db, &updated, "update", Some(&restored), Some(&after))?;
        let deleted_again = remove(&db, version(&after))?;
        assert_deleted(&db, &deleted_again, &after)?;
        assert_feed(&db, &deleted_again, "delete", Some(&after), None)?;
    }
    Ok(())
}

fn assert_feed(
    db: &Database,
    receipt: &Value,
    mutation: &str,
    before: Option<&Value>,
    after: Option<&Value>,
) -> anyhow::Result<()> {
    let expected = |snapshot: Option<&Value>| -> anyhow::Result<_> {
        Ok((
            snapshot.map(version),
            snapshot.map(narrative_snapshot_digest).transpose()?,
        ))
    };
    let actual = db.with_conn(|conn| {
        Ok(conn.query_row(
            "SELECT mutation_kind, before_version, before_digest, after_version, after_digest
               FROM narrative_change_events WHERE project_id = ?1 AND transaction_id = ?2",
            params![
                PROJECT,
                receipt["maintenanceTransactionId"].as_str().unwrap()
            ],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    (row.get(1)?, row.get(2)?),
                    (row.get(3)?, row.get(4)?),
                ))
            },
        )?)
    })?;
    assert_eq!(
        actual,
        (mutation.into(), expected(before)?, expected(after)?)
    );
    Ok(())
}

#[test]
fn foreshadow_delete_undo_rejects_missing_and_invalid_locations_without_writes(
) -> anyhow::Result<()> {
    for (node, invalidate) in [
        ("scene", "DELETE FROM tree_nodes WHERE id = ?1"),
        ("note", "DELETE FROM tree_nodes WHERE id = ?1"),
        (
            "note",
            "UPDATE tree_nodes SET node_type = 'folder' WHERE id = ?1",
        ),
        (
            "note",
            "UPDATE tree_nodes SET project_id = 'other' WHERE id = ?1",
        ),
    ] {
        let db = fixture(node, "scene")?;
        let receipt = remove(&db, 0)?;
        db.with_conn(|conn| {
            assert_eq!(conn.execute(invalidate, [node])?, 1);
            Ok(())
        })?;
        assert_rejected_without_writes(
            &db,
            || replay(&db, &receipt, "undo"),
            &format!("foreshadow replay scene '{node}' is not owned by project '{PROJECT}'"),
        )?;
    }
    Ok(())
}

#[test]
fn creates_on_a_note_and_replays_its_history() -> anyhow::Result<()> {
    let db = fixture("scene", "scene")?;
    let created = renderer_write(
        0,
        json!({ "id": "created", "title": "New", "payoffSceneId": "note",
            "payoffFromPos": 6, "payoffToPos": 9 }),
        |payload, context| {
            create_with_renderer_authority(&db, serde_json::from_value(payload)?, Some(context))
        },
    )?;
    let undone = renderer_write(
        version(&created),
        json!({
            "id": "created", "origin": "undo",
            "originalTransactionId": created["maintenanceTransactionId"],
            "undoJournalId": uuid::Uuid::new_v4().to_string(),
            "authorityRoute": "history-replay", "caller": "undo-redo-command",
            "controls": ["original-transaction", "journal-lineage", "typed-writer",
                "occ", "change-event", "change-feed"]
        }),
        |payload, context| {
            delete_with_renderer_authority(&db, serde_json::from_value(payload)?, Some(context))
        },
    )?;
    assert_eq!(table_count(&db, "foreshadows"), 1);
    replay(&db, &undone, "undo")?;
    assert_eq!(table_count(&db, "foreshadows"), 2);
    replay(&db, &undone, "redo")?;
    assert_eq!(table_count(&db, "foreshadows"), 1);
    Ok(())
}

#[test]
fn foreshadow_ai_apply_still_requires_scene_locations() -> anyhow::Result<()> {
    use crate::narrative_extraction as nex;

    let db = fixture("scene", "scene")?;
    let policy = crate::load_narrative_runtime_policy_from_db(&db)?;
    crate::set_narrative_runtime_policy(
        &db,
        crate::SetNarrativeRuntimePolicyInput {
            expected_version: policy.version,
            runtime_mode: "manual-apply".into(),
            maintenance_enabled: false,
            generic_import_enabled: false,
            background_ai_enabled: false,
        },
    )?;
    nex::narrative_extraction_create_run(
        &db,
        serde_json::from_value(json!({
            "projectId": PROJECT, "runId": "run", "surfacePathId": "foreshadow.extract",
            "scopeJson": {}, "specJson": { "domain": "foreshadow" }, "specDigest": "spec",
            "snapshotDigest": "revision-1",
            "tasks": [{ "taskId": "task", "taskKind": "extract_window" }]
        }))?,
    )?;
    let operation = "foreshadow.aggregate.create";
    let payload = json!({
        "foreshadowId": "ai-foreshadow", "hypothesisId": "foreshadow-thread:ai",
        "title": "AI proposal", "secret": false,
        "setups": [{
            "setupId": "ai-setup", "sceneId": "scene", "fromPos": 0, "toPos": 4,
            "role": "plant", "kind": "designated_existing"
        }]
    });
    let read_set = json!([{
        "inputRef": "snapshot:run", "kind": "snapshot-document", "revisionToken": "revision-1"
    }]);
    let saved = nex::narrative_extraction_save_proposal_set(
        &db,
        serde_json::from_value(json!({
            "projectId": PROJECT, "runId": "run", "proposalSetId": "set",
            "setKind": "foreshadow.extract.review@1",
            "proposals": [{
                "proposalId": "proposal", "proposalKey": "ai-foreshadow", "kind": operation,
                "payloadJson": payload,
                "reconciliationEnvelope": {
                    "schemaVersion": 1, "runId": "run", "taskId": "task",
                    "reconcilerId": "test.reconciler", "reconcilerVersion": "1.0.0",
                    "proposalSchemaId": "narrative.test", "proposalSchemaVersion": "1",
                    "sourceBasis": [{ "sourceKind": "snapshot-document", "sourceKey": "snapshot:run",
                        "revisionToken": "revision-1" }],
                    "evidenceSet": [], "readSet": read_set,
                    "readSetDigest": format!("sha256:{}", nex::digest_plan(&read_set)),
                    "changeKind": "add"
                }
            }]
        }))?,
    )?;
    let revision = &saved["proposals"][0]["revisionId"];
    nex::narrative_extraction_append_human_decision(
        &db,
        serde_json::from_value(json!({
            "projectId": PROJECT, "runId": "run", "proposalId": "proposal",
            "revisionId": revision, "decision": "approved"
        }))?,
    )?;
    let apply = |request_id: &str| {
        let prepared = nex::narrative_extraction_prepare_commit(
            &db,
            serde_json::from_value(json!({
                "projectId": PROJECT, "runId": "run", "proposalSetId": "set",
                "requestId": request_id, "planDigest": "digest", "sessionId": "ai-session",
                "operations": [{ "kind": operation, "payload": payload,
                    "proposalId": "proposal", "revisionId": revision }],
                "applications": [{ "proposalId": "proposal", "revisionId": revision }]
            }))?,
        )?;
        nex::narrative_extraction_apply_commit(
            &db,
            serde_json::from_value(json!({
                "projectId": PROJECT, "preparedCommitId": prepared["preparedCommitId"],
                "requestId": request_id, "sessionId": "ai-session", "expectedVersion": prepared["version"]
            }))?,
        )
    };
    set_scene_type(&db, "note")?;
    let error = apply("apply-note").expect_err("AI apply must reject notes");
    assert!(
        format!("{error:#}").contains("scene 'scene' not found"),
        "{error:#}"
    );
    assert_eq!(table_count(&db, "foreshadows"), 1);
    set_scene_type(&db, "scene")?;
    let applied = apply("apply-scene")?;
    let replay_payload = |request_id: &str| nex::UndoCommitPayload {
        project_id: PROJECT.into(),
        session_id: "ai-session".into(),
        surface: None,
        commit_id: applied["commitId"].as_str().map(str::to_owned),
        request_id: Some(request_id.into()),
    };
    let undo = || nex::narrative_extraction_undo_commit(&db, replay_payload("undo"));
    let redo = || nex::narrative_extraction_redo_commit(&db, replay_payload("redo"));
    undo()?;
    redo()?;
    assert_eq!(table_count(&db, "foreshadows"), 2);
    Ok(())
}

#[test]
fn author_edit_is_not_limited_by_the_placement_of_the_setups() -> anyhow::Result<()> {
    let db = fixture("note", "scene")?;
    db.with_conn(|conn| {
        conn.execute(
            "UPDATE tree_nodes SET context_mode = 'hidden' WHERE id = 'note'",
            [],
        )?;
        Ok(())
    })?;
    let edited = edit(&db, 0, json!({ "title": "Edited by the author" }))?;
    assert_eq!(version(&edited), 1);
    Ok(())
}
