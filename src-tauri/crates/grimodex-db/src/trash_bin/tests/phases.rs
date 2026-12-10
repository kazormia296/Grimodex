use super::*;
use crate::codex_writes::{agent_codex_mutate_impl, AgentCodexMutationPayload};

fn codex_payload() -> Value {
    json!({ "name": "Codex", "category": "lore", "contextMode": "mentioned" })
}

fn restore_codex(db: &Database, item_id: &str, fields: Value) -> TrashBinRestoreResult {
    create(db, structure_payload(item_id, "codex-entry", fields)).expect("capture Codex Trash row");
    restore(db, restore_request(item_id)).expect("restore Codex")
}

fn seed_references(db: &Database) {
    db.with_conn(|conn| {
        conn.execute_batch(
            "INSERT INTO projects (id, title) VALUES ('other-project', 'Other');
             INSERT INTO tree_nodes (id, project_id, node_type)
             VALUES ('local-scene', 'default-project', 'scene'),
                    ('foreign-scene', 'other-project', 'scene');
             INSERT INTO codex_detail_definitions (id, project_id, type_slug, name)
             VALUES ('local-text', 'default-project', 'lore', 'Text'),
                    ('local-null', 'default-project', 'lore', 'Nullable'),
                    ('foreign-detail', 'other-project', 'lore', 'Other');",
        )?;
        Ok(())
    })
    .expect("seed anchor scenes and detail definitions");
}

fn select_rows(db: &Database, sql: &str, id: &str) -> Vec<Value> {
    db.execute(sql, &[json!(id)], "all")
        .expect("query rows")
        .into_iter()
        .map(Value::Object)
        .collect()
}

fn phase_rows(db: &Database, entry_id: &str) -> Vec<Value> {
    select_rows(
        db,
        "SELECT * FROM codex_entry_phases WHERE entry_id = ?1 ORDER BY id",
        entry_id,
    )
}

fn phase_values(db: &Database, entry_id: &str) -> Vec<Value> {
    select_rows(
        db,
        "SELECT v.* FROM codex_phase_detail_overrides v
           JOIN codex_entry_phases p ON p.id = v.phase_id
          WHERE p.entry_id = ?1 ORDER BY v.phase_id, v.definition_id",
        entry_id,
    )
}

fn entry_context_mode(db: &Database, entry_id: &str) -> Value {
    select_rows(
        db,
        "SELECT context_mode FROM codex_entries WHERE id = ?1",
        entry_id,
    )[0]["context_mode"]
        .clone()
}

fn assert_table_fields(db: &Database, table: &str, pragma: &str, fields: &[&str]) {
    db.with_conn(|conn| {
        let mut stmt = conn.prepare(pragma)?;
        let columns = stmt.query_map([], |row| row.get::<_, String>(1))?;
        let mut count = 0;
        for column in columns {
            let column = column?;
            let mut parts = column.split('_');
            let mut key = parts.next().unwrap_or_default().to_owned();
            for part in parts {
                let mut chars = part.chars();
                if let Some(first) = chars.next() {
                    key.push(first.to_ascii_uppercase());
                    key.push_str(chars.as_str());
                }
            }
            assert!(
                fields.contains(&key.as_str()),
                "{table}.{column} is unhandled"
            );
            count += 1;
        }
        assert_eq!(count, fields.len(), "{table} field count");
        Ok(())
    })
    .expect("read current schema");
}

#[test]
fn summary_storage_trash_restore_keeps_ai_document_bytes() {
    use crate::agent_writes::agent_codex_create_impl;

    let db = test_db();
    let payload = serde_json::from_value(json!({
        "requestId": "create-for-trash", "entryId": "source-codex", "projectId": PROJECT,
        "sessionId": "sess", "typeSlug": "lore", "name": "Test", "summary": "短文",
        "model": "model-test", "authorshipSpans": [],
    }))
    .unwrap();
    agent_codex_create_impl(&db, payload).unwrap();
    let read = |id: &str| {
        select_rows(&db, "SELECT summary FROM codex_entries WHERE id = ?1", id)[0]["summary"]
            .as_str()
            .unwrap()
            .to_owned()
    };
    let original = read("source-codex");
    let mut fields = codex_payload();
    fields["summary"] = json!(original);
    let restored = restore_codex(&db, "trash-summary", fields);
    let summary = read(&restored.new_id);
    assert_eq!(summary.as_bytes(), original.as_bytes());
    let doc: Value = serde_json::from_str(&summary).expect("restored AI summary document");
    assert_eq!(
        doc["content"][0]["content"][0]["marks"][0]["attrs"]["source"],
        "ai"
    );
}

#[test]
fn restores_every_phase_and_override_column() {
    let db = test_db();
    assert_table_fields(
        &db,
        "codex_entry_phases",
        "PRAGMA table_info(codex_entry_phases)",
        &[
            "id",
            "entryId",
            "anchorNodeId",
            "label",
            "summaryOverride",
            "contentOverride",
            "contextModeOverride",
            "version",
            "createdAt",
            "updatedAt",
        ],
    );
    assert_table_fields(
        &db,
        "codex_phase_detail_overrides",
        "PRAGMA table_info(codex_phase_detail_overrides)",
        &["phaseId", "definitionId", "value"],
    );
    seed_references(&db);
    let mut fields = codex_payload();
    fields["originalId"] = json!("old-entry");
    fields["phases"] = json!([
        {
            "id": "old-first",
            "entryId": "old-entry",
            "anchorNodeId": null,
            "label": "Secret",
            "summaryOverride": null,
            "contentOverride": "Private content",
            "contextModeOverride": "hidden",
            "version": 3,
            "createdAt": "2026-08-01T00:00:00Z",
            "updatedAt": "2026-08-02T00:00:00Z",
            "detailOverrides": []
        },
        {
            "id": "old-second",
            "entryId": "old-entry",
            "anchorNodeId": "local-scene",
            "label": "Anchored",
            "summaryOverride": "Phase summary",
            "contentOverride": null,
            "contextModeOverride": null,
            "version": 7,
            "createdAt": "2026-08-03T00:00:00Z",
            "updatedAt": "2026-08-04T00:00:00Z",
            "detailOverrides": [
                { "definitionId": "local-text", "value": "Phase value" },
                { "definitionId": "local-null", "value": null }
            ]
        }
    ]);
    let result = restore_codex(&db, "complete", fields);
    assert_eq!(result.new_id, "restored-codex-entry:complete");
    assert!(result.broken_links.is_empty());
    assert_eq!(
        phase_rows(&db, &result.new_id),
        vec![
            json!({
                "id": "restored-phase:complete:0",
                "entry_id": result.new_id,
                "anchor_node_id": null,
                "label": "Secret",
                "summary_override": null,
                "content_override": "Private content",
                "context_mode_override": "hidden",
                "version": 3,
                "created_at": "2026-08-01T00:00:00Z",
                "updated_at": "2026-08-02T00:00:00Z"
            }),
            json!({
                "id": "restored-phase:complete:1",
                "entry_id": result.new_id,
                "anchor_node_id": "local-scene",
                "label": "Anchored",
                "summary_override": "Phase summary",
                "content_override": null,
                "context_mode_override": null,
                "version": 7,
                "created_at": "2026-08-03T00:00:00Z",
                "updated_at": "2026-08-04T00:00:00Z"
            }),
        ]
    );
    assert_eq!(
        phase_values(&db, &result.new_id),
        vec![
            json!({
                "phase_id": "restored-phase:complete:1",
                "definition_id": "local-null",
                "value": null
            }),
            json!({
                "phase_id": "restored-phase:complete:1",
                "definition_id": "local-text",
                "value": "Phase value"
            }),
        ]
    );
}

#[test]
fn preserves_hidden_entries_and_hidden_phases() {
    let db = test_db();
    let mut fields = codex_payload();
    fields["contextMode"] = json!("hidden");
    fields["phases"] = json!([]);
    let hidden_entry = restore_codex(&db, "hidden-entry", fields);
    assert!(hidden_entry.broken_links.is_empty());
    assert_eq!(
        entry_context_mode(&db, &hidden_entry.new_id),
        json!("hidden")
    );
    assert!(phase_rows(&db, &hidden_entry.new_id).is_empty());

    let mut fields = codex_payload();
    fields["contextMode"] = json!("always");
    fields["phases"] = json!([
        { "label": "Private", "contextModeOverride": "hidden" },
        { "label": "Always", "contextModeOverride": "always" },
        { "label": "Mention", "contextModeOverride": "mentioned" },
        { "label": "Suppress", "contextModeOverride": "suppress" }
    ]);
    let public_entry = restore_codex(&db, "public-entry", fields);
    assert!(public_entry.broken_links.is_empty());
    assert_eq!(
        entry_context_mode(&db, &public_entry.new_id),
        json!("always")
    );
    let rows = phase_rows(&db, &public_entry.new_id);
    assert_eq!(rows.len(), 4);
    for (row, mode) in rows
        .iter()
        .zip(["hidden", "always", "mentioned", "suppress"])
    {
        assert_eq!(row["context_mode_override"], json!(mode));
        assert_eq!(row["version"], json!(0));
        assert!(row["created_at"].as_str().is_some_and(|s| !s.is_empty()));
        assert!(row["updated_at"].as_str().is_some_and(|s| !s.is_empty()));
    }
}

#[test]
fn drops_missing_and_cross_project_references() {
    let db = test_db();
    seed_references(&db);
    let mut fields = codex_payload();
    fields["phases"] = json!([
        {
            "label": "Missing anchor",
            "anchorNodeId": "missing-scene",
            "contextModeOverride": "hidden",
            "detailOverrides": [
                { "definitionId": "missing-detail", "value": "lost" },
                { "definitionId": "foreign-detail", "value": "foreign" },
                { "definitionId": "local-text", "value": "retained" }
            ]
        },
        {
            "label": "Foreign anchor",
            "anchorNodeId": "foreign-scene",
            "contextModeOverride": null,
            "detailOverrides": [{ "definitionId": "missing-detail", "value": null }]
        }
    ]);
    let result = restore_codex(&db, "broken-refs", fields);
    assert_eq!(result.broken_links, ["phaseAnchor", "phaseValues"]);
    let rows = phase_rows(&db, &result.new_id);
    assert_eq!(rows.len(), 2);
    assert!(rows.iter().all(|row| row["anchor_node_id"].is_null()));
    assert_eq!(rows[0]["context_mode_override"], json!("hidden"));
    assert_eq!(
        phase_values(&db, &result.new_id),
        vec![json!({
            "phase_id": "restored-phase:broken-refs:0",
            "definition_id": "local-text",
            "value": "retained"
        })]
    );
}

#[test]
fn hides_entry_and_phases_with_invalid_or_missing_context_override() {
    let db = test_db();
    let mut fields = codex_payload();
    fields["phases"] = json!([
        { "label": "Unknown mode", "contextModeOverride": "public" },
        { "label": "Numeric mode", "contextModeOverride": 1 },
        { "label": "Missing mode" }
    ]);
    let result = restore_codex(&db, "broken-phase-modes", fields);
    assert_eq!(result.broken_links, ["entryHidden", "phaseHidden"]);
    assert_eq!(entry_context_mode(&db, &result.new_id), json!("hidden"));
    let rows = phase_rows(&db, &result.new_id);
    assert_eq!(rows.len(), 3);
    assert!(rows
        .iter()
        .all(|row| row["context_mode_override"] == json!("hidden")));
}

#[test]
fn one_invalid_phase_override_hides_the_entry_but_keeps_the_other_overrides() {
    let db = test_db();
    let mut fields = codex_payload();
    fields["contextMode"] = json!("always");
    fields["phases"] = json!([
        { "label": "Valid", "contextModeOverride": "suppress" },
        { "label": "No override", "contextModeOverride": null },
        { "label": "Wrong case", "contextModeOverride": "Hidden" }
    ]);
    let result = restore_codex(&db, "one-broken-phase", fields);
    assert_eq!(result.broken_links, ["entryHidden", "phaseHidden"]);
    assert_eq!(entry_context_mode(&db, &result.new_id), json!("hidden"));
    let rows = phase_rows(&db, &result.new_id);
    assert_eq!(rows.len(), 3);
    assert_eq!(rows[0]["context_mode_override"], json!("suppress"));
    assert!(rows[1]["context_mode_override"].is_null());
    assert_eq!(rows[2]["context_mode_override"], json!("hidden"));
}

#[test]
fn null_phase_override_is_a_valid_no_override() {
    let db = test_db();
    let mut fields = codex_payload();
    fields["contextMode"] = json!("always");
    fields["phases"] = json!([{ "label": "No override", "contextModeOverride": null }]);
    let result = restore_codex(&db, "null-override", fields);
    assert!(result.broken_links.is_empty());
    assert_eq!(entry_context_mode(&db, &result.new_id), json!("always"));
    let rows = phase_rows(&db, &result.new_id);
    assert_eq!(rows.len(), 1);
    assert!(rows[0]["context_mode_override"].is_null());
}

#[test]
fn duplicate_values_and_negative_versions_do_not_break_the_restore() {
    let db = test_db();
    seed_references(&db);
    let mut fields = codex_payload();
    fields["phases"] = json!([{
        "label": "Odd",
        "contextModeOverride": null,
        "version": -5,
        "detailOverrides": [
            { "definitionId": "local-text", "value": "first" },
            { "definitionId": "local-text", "value": "second" }
        ]
    }]);
    let result = restore_codex(&db, "duplicate-values", fields);
    assert_eq!(result.broken_links, ["phaseValues"]);
    let rows = phase_rows(&db, &result.new_id);
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["version"], json!(0));
    assert_eq!(
        phase_values(&db, &result.new_id),
        vec![json!({
            "phase_id": "restored-phase:duplicate-values:0",
            "definition_id": "local-text",
            "value": "first"
        })]
    );
}

#[test]
fn hides_entry_when_phase_capture_is_incomplete() {
    let db = test_db();
    for (item_id, extra, kept_index) in [
        ("object-instead-of-array", json!({ "phases": {} }), None),
        ("null-instead-of-array", json!({ "phases": null }), None),
        (
            "mixed-array",
            json!({ "phases": ["broken", { "label": "Kept", "contextModeOverride": null }] }),
            Some(1),
        ),
        (
            "unreadable-with-array",
            json!({
                "phasesUnreadable": true,
                "phases": [{ "label": "Kept", "contextModeOverride": null }]
            }),
            Some(0),
        ),
        (
            "unreadable-without-array",
            json!({ "phasesUnreadable": true }),
            None,
        ),
        (
            "invalid-unreadable-flag",
            json!({ "phasesUnreadable": "true" }),
            None,
        ),
    ] {
        let mut fields = codex_payload();
        fields
            .as_object_mut()
            .expect("Codex fields")
            .extend(extra.as_object().expect("phase fields").clone());
        let result = restore_codex(&db, item_id, fields);
        assert_eq!(result.broken_links, ["entryHidden", "phases"], "{item_id}");
        assert_eq!(entry_context_mode(&db, &result.new_id), json!("hidden"));
        let rows = phase_rows(&db, &result.new_id);
        if let Some(index) = kept_index {
            assert_eq!(rows.len(), 1);
            assert_eq!(
                rows[0]["id"],
                json!(format!("restored-phase:{item_id}:{index}"))
            );
            assert!(rows[0]["context_mode_override"].is_null());
        } else {
            assert!(rows.is_empty());
        }
    }
}

#[test]
fn hides_entry_with_invalid_or_missing_context_mode() {
    let db = test_db();
    for (item_id, mode) in [
        ("missing-mode", None),
        ("unknown-mode", Some(json!("public"))),
        ("non-string-mode", Some(json!(123))),
        ("null-mode", Some(Value::Null)),
    ] {
        let mut fields = codex_payload();
        fields["phases"] = json!([]);
        if let Some(mode) = mode {
            fields["contextMode"] = mode;
        } else {
            fields
                .as_object_mut()
                .expect("Codex fields")
                .remove("contextMode");
        }
        let result = restore_codex(&db, item_id, fields);
        assert_eq!(result.broken_links, ["entryHidden"]);
        assert_eq!(entry_context_mode(&db, &result.new_id), json!("hidden"));
    }
}

#[test]
fn restores_legacy_record_without_phases() {
    let db = test_db();
    let mut fields = codex_payload();
    fields["contextMode"] = json!("suppress");
    let result = restore_codex(&db, "legacy", fields.clone());
    assert!(result.broken_links.is_empty());
    assert_eq!(entry_context_mode(&db, &result.new_id), json!("suppress"));
    assert!(phase_rows(&db, &result.new_id).is_empty());

    fields
        .as_object_mut()
        .expect("Codex fields")
        .remove("contextMode");
    let result = restore_codex(&db, "legacy-missing-mode", fields);
    assert_eq!(result.broken_links, ["entryHidden"]);
    assert_eq!(entry_context_mode(&db, &result.new_id), json!("hidden"));
    assert!(phase_rows(&db, &result.new_id).is_empty());
}

#[test]
fn phase_insert_failure_rolls_back_restore_and_keeps_trash_item() {
    let db = test_db();
    let mut fields = codex_payload();
    fields["phases"] = json!([
        { "label": "First", "contextModeOverride": null },
        { "label": "Second", "contextModeOverride": "hidden" }
    ]);
    fields["stickies"] = json!([{
        "body": "Captured sticky",
        "paletteId": "paper",
        "colorSlot": 0,
        "inlineOffset": 12.5,
        "blockOffset": 0.0,
        "zIndex": 1
    }]);
    create(
        &db,
        structure_payload("phase-failure", "codex-entry", fields),
    )
    .expect("capture Codex with phases and sticky");
    db.with_conn(|conn| {
        conn.execute_batch(
            "CREATE TRIGGER fail_restore_phase
               BEFORE INSERT ON codex_entry_phases
               WHEN NEW.id = 'restored-phase:phase-failure:1'
             BEGIN
               SELECT RAISE(ABORT, 'forced phase insert failure');
             END;",
        )?;
        Ok(())
    })
    .expect("install failure trigger");

    let error = restore(&db, restore_request("phase-failure")).expect_err("phase insert must fail");
    assert!(error.to_string().contains("forced phase insert failure"));
    let entry_id = "restored-codex-entry:phase-failure";
    assert!(select_rows(&db, "SELECT id FROM codex_entries WHERE id = ?1", entry_id).is_empty());
    assert!(phase_rows(&db, entry_id).is_empty());
    assert!(select_rows(
        &db,
        "SELECT id FROM editor_stickies WHERE document_key = ?1",
        "codex:restored-codex-entry%3Aphase-failure:base",
    )
    .is_empty());
    assert!(select_rows(
        &db,
        "SELECT id FROM change_events WHERE op_type = ?1",
        "trash.restore",
    )
    .is_empty());
    assert_eq!(
        select_rows(
            &db,
            "SELECT id FROM trash_items WHERE id = ?1",
            "phase-failure"
        ),
        vec![json!({ "id": "phase-failure" })]
    );
}

#[test]
fn restored_phase_chains_into_normal_update_and_delete() {
    let db = test_db();
    seed_references(&db);
    let mut fields = codex_payload();
    fields["phases"] = json!([{
        "label": "Before",
        "contextModeOverride": "hidden",
        "version": 3,
        "detailOverrides": [
            { "definitionId": "local-text", "value": "Phase value" },
            { "definitionId": "local-null", "value": null }
        ]
    }]);
    let result = restore_codex(&db, "feed", fields);
    let phase_id = "restored-phase:feed:0";
    for (operation, version_field, version) in [
        ("phase.update", "baseVersion", 3),
        ("phase.delete", "expectedVersion", 4),
    ] {
        let mut fields = json!({
            "operation": operation,
            "projectId": PROJECT,
            "requestId": format!("{operation}-request"),
            "sessionId": "session-1",
            "eventUid": format!("{operation}-event"),
            "origin": "human",
            "surface": "manual",
            "phaseId": phase_id,
        });
        fields[version_field] = json!(version);
        if operation == "phase.update" {
            fields["label"] = json!("After");
        }
        let mutation: AgentCodexMutationPayload =
            serde_json::from_value(fields).expect("phase mutation");
        agent_codex_mutate_impl(&db, mutation).expect("phase mutation must chain");
        if operation == "phase.update" {
            let rows = phase_rows(&db, &result.new_id);
            assert_eq!(rows[0]["label"], json!("After"));
            assert_eq!(rows[0]["version"], json!(4));
            assert_eq!(rows[0]["context_mode_override"], json!("hidden"));
        }
    }
    assert!(phase_rows(&db, &result.new_id).is_empty());
    let events = select_rows(
        &db,
        "SELECT t.source_domain, e.mutation_kind, e.before_version, e.after_version
           FROM narrative_change_events e
           JOIN narrative_change_transactions t ON t.id = e.transaction_id
          WHERE json_extract(e.object_key_json, '$.phaseId') = ?1
          ORDER BY e.canonical_sequence",
        phase_id,
    );
    assert_eq!(
        events,
        vec![
            json!({
                "source_domain": "trash.restore",
                "mutation_kind": "restore",
                "before_version": null,
                "after_version": 3
            }),
            json!({
                "source_domain": "phase.update",
                "mutation_kind": "update",
                "before_version": 3,
                "after_version": 4
            }),
            json!({
                "source_domain": "phase.delete",
                "mutation_kind": "delete",
                "before_version": 4,
                "after_version": null
            }),
        ]
    );
}

#[test]
fn retry_keeps_one_phase_and_one_restore_audit_event() {
    let db = test_db();
    let mut fields = codex_payload();
    fields["phases"] = json!([{ "label": "Once", "contextModeOverride": "hidden" }]);
    let result = restore_codex(&db, "retry-phase", fields);
    let mut request = restore_request("retry-phase");
    request.session_id = "another-session".to_owned();
    assert_eq!(restore(&db, request).expect("replay restore"), result);
    let phases = phase_rows(&db, &result.new_id);
    assert_eq!(phases.len(), 1);
    assert_eq!(phases[0]["id"], json!("restored-phase:retry-phase:0"));
    assert_eq!(
        select_rows(
            &db,
            "SELECT COUNT(*) AS count FROM change_events WHERE op_type = ?1",
            "trash.restore",
        ),
        vec![json!({ "count": 1 })]
    );
}

fn phase_sticky(body: &str, z_index: i64) -> Value {
    json!({
        "body": body,
        "paletteId": "paper",
        "colorSlot": 3,
        "inlineOffset": 12.5,
        "blockOffset": -3.25,
        "zIndex": z_index
    })
}

fn stickies_of(db: &Database, entry_id: &str) -> Vec<Value> {
    select_rows(
        db,
        "SELECT body, phase_id, color_slot, inline_offset, block_offset, z_index
           FROM editor_stickies WHERE codex_entry_id = ?1 ORDER BY body",
        entry_id,
    )
}

#[test]
fn restores_phase_stickies_onto_the_restored_phases() {
    let db = test_db();
    let mut fields = codex_payload();
    fields["phases"] = json!([
        { "label": "First", "contextModeOverride": null,
          "stickies": [phase_sticky("a", 1), phase_sticky("b", 2)] },
        { "label": "Second", "contextModeOverride": "hidden",
          "stickies": [phase_sticky("c", 3)] },
        { "label": "Third", "contextModeOverride": null }
    ]);
    fields["stickies"] = json!([phase_sticky("base", 4)]);

    let result = restore_codex(&db, "phase-stickies", fields);

    assert!(result.broken_links.is_empty(), "{:?}", result.broken_links);
    let row = |body: &str, phase: Option<usize>, z_index: i64| {
        json!({
            "body": body,
            "phase_id": phase.map(|index| format!("restored-phase:phase-stickies:{index}")),
            "color_slot": 3,
            "inline_offset": 12.5,
            "block_offset": -3.25,
            "z_index": z_index
        })
    };
    assert_eq!(
        stickies_of(&db, &result.new_id),
        vec![
            row("a", Some(0), 1),
            row("b", Some(0), 2),
            row("base", None, 4),
            row("c", Some(1), 3),
        ]
    );
}

#[test]
fn unusable_phase_stickies_are_reported_once_and_the_rest_restore() {
    let db = test_db();
    let mut fields = codex_payload();
    fields["phases"] = json!([
        { "label": "First", "contextModeOverride": null,
          "stickies": [{ "body": "欄が足りない" }, phase_sticky("残る", 1)] },
        { "label": "Second", "contextModeOverride": null, "stickies": "壊れている" }
    ]);
    fields["stickies"] = json!([{}]);

    let result = restore_codex(&db, "broken-phase-stickies", fields);

    assert_eq!(result.broken_links, ["stickies"]);
    let bodies: Vec<Value> = stickies_of(&db, &result.new_id)
        .into_iter()
        .map(|row| row["body"].clone())
        .collect();
    assert_eq!(bodies, vec![json!("残る")]);
}
