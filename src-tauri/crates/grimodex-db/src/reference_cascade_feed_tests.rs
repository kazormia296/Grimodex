use super::*;
use crate::narrative_extraction::change_feed::narrative_object_key;
use crate::{domain_writes as tree, snippet_writes};
use anyhow::Result;
use serde::de::DeserializeOwned;

const PROJECT: &str = "reference-feed";
const SESSION: &str = "reference-feed-session";
const NOW: &str = "2026-12-08T00:00:00.000Z";
const DOC: &str = r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Original"}]}]}"#;

fn dto<T: DeserializeOwned>(payload: Value) -> T {
    serde_json::from_value(payload).expect("test payload")
}

fn db() -> Result<Database> {
    let db = crate::test_support::current_schema_memory()?;
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO projects (id, title) VALUES (?1, 'Reference feed')",
            [PROJECT],
        )?;
        crate::narrative_extraction::ensure_scope_registry_in_tx(conn, PROJECT, NOW)?;
        Ok(())
    })?;
    Ok(db)
}

fn human() -> RendererCanonicalWriteContext {
    let id = uuid::Uuid::new_v4().to_string();
    dto(json!({
        "requestId": id, "eventUid": id, "origin": "human",
        "authorityRoute": "human-direct", "caller": "human-ui", "controls": HUMAN_DIRECT_CONTROLS,
    }))
}

fn replay_context(origin: NarrativeChangeOrigin, receipt: &Value) -> RendererCanonicalWriteContext {
    let id = uuid::Uuid::new_v4().to_string();
    dto(json!({
        "requestId": id, "eventUid": id, "origin": origin,
        "authorityRoute": "history-replay", "caller": "history-controller",
        "controls": HISTORY_REPLAY_CONTROLS,
        "originalTransactionId": receipt["maintenanceTransactionId"],
        "undoJournalId": receipt["undoJournalId"],
    }))
}

fn wire(context: &RendererCanonicalWriteContext, fields: Value) -> Value {
    let mut value = serde_json::to_value(context).expect("serialize test context");
    // `contextMode` の null は、メモの作成の口が断る。指定が無い時は欄ごと外す。
    if value["contextMode"].is_null() {
        value.as_object_mut().unwrap().remove("contextMode");
    }
    value["projectId"] = json!(PROJECT);
    value["sessionId"] = json!(SESSION);
    value["surface"] = json!("manual");
    value
        .as_object_mut()
        .unwrap()
        .extend(fields.as_object().unwrap().clone());
    value
}

fn stamp(db: &Database, table: &str, id: &str) -> Result<(i64, String)> {
    db.with_conn(|conn| {
        Ok(conn.query_row(
            &format!("SELECT version, updated_at FROM {table} WHERE id = ?1"),
            [id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?)
    })
}

fn assert_update(db: &Database, receipt: &Value, key: Value, paths: &[&str]) -> Result<()> {
    db.with_conn(|conn| {
        let (actual, before_version, after_version, before, after): (
            String,
            i64,
            i64,
            String,
            String,
        ) = conn.query_row(
            "SELECT changed_paths_json, before_version, after_version, before_digest, after_digest
                   FROM narrative_change_events
                  WHERE transaction_id = ?1 AND object_key_json = ?2 AND mutation_kind = 'update'",
            rusqlite::params![
                receipt["maintenanceTransactionId"].as_str(),
                key.to_string()
            ],
            |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                ))
            },
        )?;
        assert_eq!(serde_json::from_str::<Value>(&actual)?, json!(paths));
        assert_eq!(before_version, after_version);
        assert_ne!(before, after);
        Ok(())
    })
}

fn assert_no_update(db: &Database, receipt: &Value, key: Value) -> Result<()> {
    db.with_conn(|conn| {
        let count: i64 = conn.query_row(
            "SELECT COUNT(*) FROM narrative_change_events
              WHERE transaction_id = ?1 AND object_key_json = ?2",
            rusqlite::params![
                receipt["maintenanceTransactionId"].as_str(),
                key.to_string()
            ],
            |row| row.get(0),
        )?;
        assert_eq!(count, 0);
        Ok(())
    })
}

fn create_node(
    db: &Database,
    id: &str,
    kind: &str,
    parent: Option<&str>,
    order: &str,
) -> Result<Value> {
    let context = human();
    tree::tree_node_create_wire_with_authority(
        db,
        dto(wire(
            &context,
            json!({
                "id": id, "nodeType": kind, "title": id, "sortOrder": order, "parentId": parent,
                "content": (kind == "scene").then_some(DOC),
                "canonicalPayload": {"parentId": parent, "sortOrder": order, "title": id},
            }),
        )),
        Some(context),
    )
}

fn patch_node(db: &Database, id: &str, patch: Value) -> Result<Value> {
    let context = human();
    tree::tree_node_patch_with_authority(
        db,
        dto(wire(
            &context,
            json!({
                "nodeId": id, "patch": patch, "baseVersion": stamp(db, "tree_nodes", id)?.0,
                "bumpVersion": true, "updatedAt": chrono::Utc::now().to_rfc3339(),
                "canonicalPayload": {"fields": patch.as_object().unwrap().keys().collect::<Vec<_>>()},
            }),
        )),
        Some(context),
    )
}

fn delete_node(db: &Database, id: &str) -> Result<Value> {
    let context = human();
    tree::tree_node_delete_with_authority(
        db,
        dto(wire(
            &context,
            json!({"nodeId": id, "canonicalPayload": {"id": id}}),
        )),
        Some(context),
    )
}

fn create_codex(
    db: &Database,
    kind: &str,
    mut context: RendererCanonicalWriteContext,
) -> Result<Value> {
    context.canonical_payload = Some(json!({"name": "Codex", "type": kind, "parentId": null}));
    let mut fields = wire(
        &context,
        json!({
            "entryId": "codex", "typeSlug": kind, "name": "Codex", "authorshipSpans": [],
        }),
    );
    if context.origin == NarrativeChangeOrigin::AiApply {
        fields["surface"] = json!("in-app-agent");
    }
    renderer_codex_create_impl(db, dto(fields), context)
}

fn delete_codex(db: &Database, mut context: RendererCanonicalWriteContext) -> Result<Value> {
    let row = db.with_conn(|conn| collect_codex_entry_snapshot(conn, "codex"))?;
    context.canonical_payload = Some(json!({"name": row["name"], "type": row["type"]}));
    let surface = if context.origin == NarrativeChangeOrigin::AiApply {
        "in-app-agent"
    } else {
        "manual"
    };
    renderer_codex_delete_impl(
        db,
        dto(wire(
            &context,
            json!({
                "entryId": "codex", "baseVersion": row["version"], "surface": surface,
            }),
        )),
        context,
    )
}

fn journal(db: &Database, receipt: &Value, direction: &str) -> Result<Value> {
    agent_undo_journal_impl(
        db,
        dto(json!({
            "requestId": uuid::Uuid::new_v4().to_string(), "projectId": PROJECT, "sessionId": SESSION,
            "journalId": receipt["undoJournalId"], "direction": direction, "origin": direction,
            "authorityRoute": "history-replay", "caller": "undo-redo-command", "controls": HISTORY_REPLAY_CONTROLS,
        })),
    )
}

fn save_body(db: &Database, text: &str) -> Result<()> {
    let id = uuid::Uuid::new_v4().to_string();
    let content = json!({"type": "doc", "content": [{"type": "paragraph",
        "content": [{"type": "text", "text": text}]}]})
    .to_string();
    let chars = text.encode_utf16().count();
    let base_version = stamp(db, "tree_nodes", "scene")?.0;
    let saved = crate::scene_body::save_scene_body_bundle(
        db,
        dto(json!({
            "sceneId": "scene", "projectId": PROJECT, "requestId": id, "sessionId": SESSION, "eventUid": id,
            "origin": "human", "includeSidecars": true, "baseVersion": base_version,
            "updatedAt": chrono::Utc::now().to_rfc3339(),
            "contentJson": content, "charCount": chars, "docContentSize": chars + 2,
            "unplacedBeatsDoc": "[]", "placedBeatPreview": null, "unplacedBeatPreview": null,
            "authorshipSpans": [], "foreshadowSetups": [], "foreshadowPayoffs": [], "foreshadowBaseVersions": {},
            "annotationAnchors": [], "beatMentions": [], "beatPovOverrides": [],
        })),
    )?;
    let stored = db.with_conn(|conn| {
        Ok(conn.query_row(
            "SELECT content FROM tree_nodes WHERE id = 'scene'",
            [],
            |row| row.get::<_, String>(0),
        )?)
    })?;
    assert_eq!(stored, content);
    assert_eq!(stamp(db, "tree_nodes", "scene")?.0, saved.content_version);
    Ok(())
}

fn edit_and_delete_scene(db: &Database) -> Result<()> {
    save_body(db, "Body after deleting the reference")?;
    patch_node(db, "scene", json!({"title": "Edited scene"}))?;
    delete_node(db, "scene")?;
    Ok(())
}

fn create_event(db: &Database, id: &str, references: Value) -> Result<Value> {
    let context = human();
    let mut fields =
        json!({"eventId": id, "title": id, "startTime": 10, "startGranularity": "day"});
    fields
        .as_object_mut()
        .unwrap()
        .extend(references.as_object().unwrap().clone());
    agent_event_create_with_authority_impl(db, dto(wire(&context, fields)), Some(context))
}

fn edit_event(
    db: &Database,
    id: &str,
    context: RendererCanonicalWriteContext,
    surface: &str,
) -> Result<Value> {
    let payload = dto(wire(
        &context,
        json!({
            "eventId": id, "baseVersion": stamp(db, "events", id)?.0, "title": format!("Edited by {surface}"), "surface": surface,
        }),
    ));
    if surface == "mcp" {
        agent_event_update_with_request_impl(db, payload, Some(&context.request_id), None)
    } else {
        agent_event_update_with_authority_impl(db, payload, context)
    }
}

fn delete_event(db: &Database, id: &str) -> Result<Value> {
    let context = human();
    agent_event_delete_with_authority_impl(
        db,
        dto(wire(
            &context,
            json!({
                "eventId": id, "baseVersion": stamp(db, "events", id)?.0,
            }),
        )),
        context,
    )
}

fn create_snippet(db: &Database, id: &str, scene_id: Option<&str>) -> Result<Value> {
    snippet_writes::create(
        db,
        dto(wire(
            &human(),
            json!({
                "snippetId": id, "title": "Original", "content": DOC, "contentSource": "human",
                "sceneId": scene_id, "canonicalPayload": {"title": "Original", "sceneId": scene_id},
            }),
        )),
    )
}

fn edit_and_delete_snippet(db: &Database, id: &str) -> Result<()> {
    let before = stamp(db, "snippets", id)?.0;
    snippet_writes::update(
        db,
        dto(wire(
            &human(),
            json!({
                "snippetId": id, "baseVersion": before, "title": "Edited snippet",
                "canonicalPayload": {"fields": ["title"]},
            }),
        )),
    )?;
    snippet_writes::delete(
        db,
        dto(wire(
            &human(),
            json!({
                "snippetId": id, "baseVersion": stamp(db, "snippets", id)?.0,
                "canonicalPayload": {"title": "Edited snippet"},
            }),
        )),
    )?;
    Ok(())
}

#[test]
fn codex_delete_keeps_body_title_and_chronicle_writable() -> Result<()> {
    for (kind, tree_field, event_fields, paths) in [
        (
            "character",
            "povCharacterId",
            json!({"primaryCodexId": "codex", "participantCodexIds": ["codex"]}),
            &["/participants", "/primaryCodexId"][..],
        ),
        (
            "location",
            "locationId",
            json!({"locationCodexId": "codex"}),
            &["/locationCodexId"],
        ),
    ] {
        let db = db()?;
        create_codex(&db, kind, human())?;
        for (id, kind, sort) in [
            ("scene", "scene", "a0"),
            ("note", "note", "a1"),
            ("other", "scene", "a2"),
        ] {
            create_node(&db, id, kind, None, sort)?;
        }
        patch_node(&db, "scene", json!({(tree_field): "codex"}))?;
        patch_node(&db, "note", json!({(tree_field): "codex"}))?;
        let note_key = json!({"kind": "component", "componentId": "tree-node:note"});
        let alias_key = json!({"kind": "component", "componentId": "map-note:note"});
        db.with_conn(|conn| {
            use crate::canonical_feed_snapshots::object_key_identity;
            conn.execute(
                "INSERT INTO narrative_change_object_heads
                    (project_id, object_identity, after_version, after_digest, event_id,
                     canonical_sequence, event_ordinal, updated_at)
                 SELECT project_id, ?3, after_version, after_digest, event_id,
                        canonical_sequence, event_ordinal, updated_at
                   FROM narrative_change_object_heads
                  WHERE project_id = ?1 AND object_identity = ?2",
                rusqlite::params![
                    PROJECT,
                    object_key_identity(&note_key)?,
                    object_key_identity(&alias_key)?,
                ],
            )?;
            Ok(())
        })?;
        save_body(&db, "Body before deletion")?;
        create_event(&db, "event", event_fields)?;
        create_event(&db, "unrelated-event", json!({}))?;
        let scene_before = stamp(&db, "tree_nodes", "scene")?;
        let event_before = stamp(&db, "events", "event")?;
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO narrative_structure_health_findings
                    (project_id, finding_id, kind, subject_kind, subject_id, basis_digest, state, version)
                 VALUES (?1, zeroblob(32), 'generic-surface', 'entry', 'codex', zeroblob(32), 'active', 1)",
                [PROJECT],
            )?;
            Ok(())
        })?;

        let deleted = delete_codex(&db, human())?;
        db.with_conn(|conn| {
            let subject: String = conn.query_row(
                "SELECT subject_id FROM narrative_structure_health_findings WHERE project_id = ?1",
                [PROJECT],
                |row| row.get(0),
            )?;
            assert_eq!(subject, "codex");
            Ok(())
        })?;
        let path = format!("/{tree_field}");
        assert_update(
            &db,
            &deleted,
            narrative_object_key("scene", "scene"),
            &[&path],
        )?;
        assert_update(&db, &deleted, note_key, &[&path])?;
        assert_update(&db, &deleted, alias_key, &[&path])?;
        assert_update(&db, &deleted, narrative_object_key("event", "event"), paths)?;
        assert_no_update(&db, &deleted, narrative_object_key("scene", "other"))?;
        assert_no_update(
            &db,
            &deleted,
            narrative_object_key("event", "unrelated-event"),
        )?;
        assert_eq!(stamp(&db, "tree_nodes", "scene")?, scene_before);
        assert_eq!(stamp(&db, "events", "event")?, event_before);
        edit_and_delete_scene(&db)?;
        patch_node(&db, "note", json!({"title": "Edited note"}))?;
        delete_node(&db, "note")?;
        edit_event(&db, "event", human(), "manual")?;
        delete_event(&db, "event")?;
    }
    Ok(())
}

#[test]
fn interactive_agent_codex_delete_leaves_event_writable_by_agent_and_mcp() -> Result<()> {
    let db = db()?;
    create_codex(
        &db,
        "character",
        tests::renderer_agent_context("agent-create", "agent-create"),
    )?;
    let context = tests::renderer_agent_context("agent-event", "agent-event");
    agent_event_create_with_authority_impl(
        &db,
        dto(wire(
            &context,
            json!({
                "eventId": "event", "title": "Event", "startTime": 10, "startGranularity": "day",
                "surface": "in-app-agent", "participantCodexIds": ["codex"],
            }),
        )),
        Some(context),
    )?;
    let receipt = delete_codex(
        &db,
        tests::renderer_agent_context("agent-delete", "agent-delete"),
    )?;
    assert_update(
        &db,
        &receipt,
        narrative_object_key("event", "event"),
        &["/participants"],
    )?;
    edit_event(
        &db,
        "event",
        tests::renderer_agent_context("agent-edit", "agent-edit"),
        "in-app-agent",
    )?;
    edit_event(&db, "event", human(), "mcp")?;
    delete_event(&db, "event")?;
    Ok(())
}

#[test]
fn renderer_replays_codex_deletion_and_undoes_creation() -> Result<()> {
    for undo_creation in [true, false] {
        let db = db()?;
        let created = create_codex(&db, "character", human())?;
        let delete_context = if undo_creation {
            replay_context(NarrativeChangeOrigin::Undo, &created)
        } else {
            let deleted = delete_codex(&db, human())?;
            create_codex(
                &db,
                "character",
                replay_context(NarrativeChangeOrigin::Undo, &deleted),
            )?;
            replay_context(NarrativeChangeOrigin::Redo, &deleted)
        };
        create_node(&db, "scene", "scene", None, "a0")?;
        patch_node(&db, "scene", json!({"povCharacterId": "codex"}))?;
        let removed = delete_codex(&db, delete_context)?;
        assert_update(
            &db,
            &removed,
            narrative_object_key("scene", "scene"),
            &["/povCharacterId"],
        )?;
        edit_and_delete_scene(&db)?;
    }
    Ok(())
}

#[test]
fn journal_replays_codex_deletion_and_undoes_creation() -> Result<()> {
    // A legacy (root-only) delete journal still refuses to redo and writes nothing.
    for mode in ["create-undo", "delete-redo"] {
        let db = db()?;
        let created = create_codex(&db, "character", human())?;
        let (source, direction) = if mode == "create-undo" {
            (created, "undo")
        } else {
            let deleted = delete_codex(&db, human())?;
            journal(&db, &deleted, "undo")?;
            (deleted, "redo")
        };
        create_node(&db, "scene", "scene", None, "a0")?;
        patch_node(&db, "scene", json!({"povCharacterId": "codex"}))?;
        let removed = journal(&db, &source, direction)?;
        assert_update(
            &db,
            &removed,
            narrative_object_key("scene", "scene"),
            &["/povCharacterId"],
        )?;
        edit_and_delete_scene(&db)?;
    }
    Ok(())
}

#[test]
fn deleting_scenes_folders_and_notes_preserves_surviving_references() -> Result<()> {
    for root_kind in ["scene", "folder", "note"] {
        let db = db()?;
        create_node(&db, "root", root_kind, None, "a0")?;
        let reference = match root_kind {
            "folder" => {
                create_node(&db, "child", "folder", Some("root"), "a0")?;
                create_node(&db, "scene", "scene", Some("child"), "a0")?;
                "scene"
            }
            _ => "root",
        };
        if root_kind == "note" {
            // A legacy snippet can point at a note via the unrestricted foreign key.
            // Seed it before its first typed edit so that edit writes the true prior head.
            db.with_conn(|conn| {
                conn.execute(
                    "INSERT INTO snippets (id, project_id, scene_id) VALUES ('snippet', ?1, 'root')",
                    [PROJECT],
                )?;
                Ok(())
            })?;
            snippet_writes::update(
                &db,
                dto(wire(
                    &human(),
                    json!({
                        "snippetId": "snippet", "baseVersion": stamp(&db, "snippets", "snippet")?.0,
                        "title": "Before note deletion", "canonicalPayload": {"fields": ["title"]},
                    }),
                )),
            )?;
        } else {
            create_snippet(&db, "snippet", Some(reference))?;
            create_event(
                &db,
                "event",
                json!({"revealSceneId": reference, "sceneIds": [reference]}),
            )?;
        }
        create_snippet(&db, "other-snippet", None)?;
        let before = stamp(&db, "snippets", "snippet")?;
        let receipt = delete_node(&db, "root")?;
        assert_update(
            &db,
            &receipt,
            narrative_object_key("snippet", "snippet"),
            &["/sceneId"],
        )?;
        assert_no_update(
            &db,
            &receipt,
            narrative_object_key("snippet", "other-snippet"),
        )?;
        assert_eq!(stamp(&db, "snippets", "snippet")?, before);
        edit_and_delete_snippet(&db, "snippet")?;
        if root_kind != "note" {
            assert_update(
                &db,
                &receipt,
                narrative_object_key("event", "event"),
                &["/revealSceneId", "/sceneIds"],
            )?;
            edit_event(&db, "event", human(), "manual")?;
            delete_event(&db, "event")?;
        }
    }
    Ok(())
}

#[test]
fn deleting_a_scene_records_the_event_whose_author_reveal_scene_it_was() -> Result<()> {
    let db = db()?;
    create_node(&db, "root", "scene", None, "a0")?;
    // 出来事は場面を sceneIds で指さない（既存の記録の /sceneIds を混ぜない）。
    create_event(&db, "event", json!({}))?;
    // 直接の SQL で欄を書くと、変更の記録（指紋）と食い違う。人の更新の経路で設定する。
    let context = human();
    let author = dto(wire(
        &context,
        json!({
            "eventId": "event", "baseVersion": stamp(&db, "events", "event")?.0,
            "authorRevealSceneId": "root",
        }),
    ));
    agent_event_update_with_authority_impl(&db, author, context)?;
    let receipt = delete_node(&db, "root")?;
    assert_update(
        &db,
        &receipt,
        narrative_object_key("event", "event"),
        &["/authorRevealSceneId"],
    )?;
    db.with_conn(|conn| {
        let value: Option<String> = conn.query_row(
            "SELECT author_reveal_scene_id FROM events WHERE id = 'event'",
            [],
            |row| row.get(0),
        )?;
        assert_eq!(value, None, "the foreign key clears the author's scene");
        Ok(())
    })?;
    Ok(())
}

#[test]
fn deleting_a_pov_referenced_by_hundreds_of_scenes_uses_one_transaction() -> Result<()> {
    const SCENES: i64 = 501;
    let db = db()?;
    create_codex(&db, "character", human())?;
    for index in 0..SCENES {
        let id = format!("scene-{index}");
        create_node(&db, &id, "scene", None, &format!("a{index:03}"))?;
        patch_node(&db, &id, json!({"povCharacterId": "codex"}))?;
    }
    let receipt = delete_codex(&db, human())?;
    db.with_conn(|conn| {
        let (count, updated): (i64, i64) = conn.query_row(
            "SELECT (SELECT COUNT(*) FROM tree_nodes WHERE pov_character_id IS NULL),
                    (SELECT COUNT(*) FROM narrative_change_events
                      WHERE transaction_id = ?1 AND json_extract(object_key_json, '$.kind') = 'scene'
                        AND before_version = after_version AND mutation_kind = 'update')",
            [receipt["maintenanceTransactionId"].as_str()],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        assert_eq!((count, updated), (SCENES, SCENES));
        let sequence: i64 = conn.query_row(
            "SELECT source_change_event_sequence FROM narrative_change_transactions WHERE id = ?1",
            [receipt["maintenanceTransactionId"].as_str()],
            |row| row.get(0),
        )?;
        let page = crate::narrative_extraction::change_feed::get_changes_since(
            conn, PROJECT, sequence - 1, 1,
        )?;
        assert_eq!(
            page.iter().filter(|event| event.object_key["kind"] == "scene").count(),
            SCENES as usize,
        );
        Ok(())
    })?;
    patch_node(&db, "scene-500", json!({"title": "Still editable"}))?;
    delete_node(&db, "scene-500")?;
    Ok(())
}

#[test]
fn a_reference_that_is_already_out_of_step_still_refuses_the_deletion() -> Result<()> {
    let db = db()?;
    create_node(&db, "scene", "scene", None, "a0")?;
    create_snippet(&db, "snippet", Some("scene"))?;
    // A change without a Feed event, as an older build could leave behind.
    db.with_conn(|conn| {
        conn.execute(
            "UPDATE snippets SET title = 'drifted' WHERE id = 'snippet'",
            [],
        )?;
        Ok(())
    })?;

    let error = delete_node(&db, "scene").expect_err("the deletion keeps the continuity check");
    assert!(
        format!("{error:#}").contains("NARRATIVE_CHANGE_FEED_DISCONTINUITY"),
        "{error:#}"
    );
    assert_eq!(stamp(&db, "tree_nodes", "scene")?.0, 0);
    Ok(())
}

#[test]
fn a_plot_thread_stays_writable_after_its_start_scene_is_deleted() -> Result<()> {
    let db = db()?;
    create_node(&db, "scene", "scene", None, "a0")?;
    let context = |id: &str| {
        json!({
            "requestId": id, "eventUid": id, "sessionId": SESSION, "origin": "human",
            "projectId": PROJECT,
        })
    };
    let mut create = context("plot-create");
    create["id"] = json!("thread");
    create["name"] = json!("Thread");
    create["sortOrder"] = json!("a0");
    crate::plot_threads::create(&db, dto(create))?;
    // The screen never writes these columns; a restored snapshot may carry them.
    db.with_conn(|conn| {
        conn.execute(
            "UPDATE plot_threads SET start_node_id = 'scene' WHERE id = 'thread'",
            [],
        )?;
        Ok(())
    })?;
    delete_node(&db, "scene")?;

    let mut patch = context("plot-update");
    patch["name"] = json!("Renamed");
    patch["baseVersion"] = json!(stamp(&db, "plot_threads", "thread")?.0);
    crate::plot_threads::update(&db, "thread".to_string(), dto(patch))?;
    let mut remove = context("plot-delete");
    remove["id"] = json!("thread");
    remove["baseVersion"] = json!(stamp(&db, "plot_threads", "thread")?.0);
    crate::plot_threads::delete(&db, dto(remove))?;
    Ok(())
}

#[test]
fn undoing_an_event_creation_keeps_its_causal_partner_writable() -> Result<()> {
    for partner_is_cause in [true, false] {
        let db = db()?;
        create_node(&db, "folder", "folder", None, "a0")?;
        create_node(&db, "scene", "scene", Some("folder"), "a0")?;
        create_event(&db, "partner", json!({"revealSceneId": "scene"}))?;
        let created = create_event(&db, "created", json!({}))?;
        let (cause, effect) = if partner_is_cause {
            ("partner", "created")
        } else {
            ("created", "partner")
        };
        agent_event_relation_mutate_impl(
            &db,
            dto(json!({
                "requestId": "link", "projectId": PROJECT, "sessionId": SESSION,
                "causeEventId": cause, "effectEventId": effect,
            })),
            true,
        )?;

        let undone = journal(&db, &created, "undo")?;

        assert_update(
            &db,
            &undone,
            json!({"kind": "chronicle-event", "eventId": "partner"}),
            &["/relations"],
        )?;
        edit_event(&db, "partner", human(), "manual")?;
        delete_node(&db, "scene")?;
        delete_node(&db, "folder")?;
        delete_event(&db, "partner")?;
    }
    Ok(())
}

fn foreshadow_context() -> Value {
    let id = uuid::Uuid::new_v4().to_string();
    json!({
        "projectId": PROJECT, "requestId": id, "sessionId": SESSION, "eventUid": id, "origin": "human",
    })
}

fn create_foreshadow(db: &Database) -> Result<()> {
    let mut payload = foreshadow_context();
    payload["id"] = json!("f");
    payload["title"] = json!("F");
    crate::foreshadow::create(db, dto(payload))?;
    Ok(())
}

fn foreshadow_version(db: &Database) -> Result<i64> {
    db.with_conn(|conn| {
        Ok(conn.query_row(
            "SELECT version FROM foreshadows WHERE id = 'f'",
            [],
            |row| row.get(0),
        )?)
    })
}

/// A body save whose marks start at `at`, so that moving them records the foreshadow again.
fn save_marked(db: &Database, scene: &str, side: &str, at: i64) -> Result<()> {
    let id = uuid::Uuid::new_v4().to_string();
    let text = "Original text of the scene";
    let content = json!({"type": "doc", "content": [{"type": "paragraph",
        "content": [{"type": "text", "text": text}]}]})
    .to_string();
    let chars = text.encode_utf16().count();
    let version = foreshadow_version(db)?;
    let mut setups = Vec::new();
    let mut payoffs = Vec::new();
    if side == "setup" {
        setups.push(json!({"id": format!("setup-{scene}"), "foreshadowId": "f",
            "baseVersion": version, "fromPos": at, "toPos": at + 3}));
    } else {
        payoffs.push(json!({"foreshadowId": "f", "baseVersion": version,
            "fromPos": at, "toPos": at + 3}));
    }
    crate::scene_body::save_scene_body_bundle(
        db,
        dto(json!({
            "sceneId": scene, "projectId": PROJECT, "requestId": id, "sessionId": SESSION, "eventUid": id,
            "origin": "human", "includeSidecars": true,
            "baseVersion": stamp(db, "tree_nodes", scene)?.0,
            "updatedAt": chrono::Utc::now().to_rfc3339(),
            "contentJson": content, "charCount": chars, "docContentSize": chars + 2,
            "unplacedBeatsDoc": "[]", "placedBeatPreview": null, "unplacedBeatPreview": null,
            "authorshipSpans": [], "foreshadowSetups": setups, "foreshadowPayoffs": payoffs,
            "foreshadowBaseVersions": {"f": version},
            "annotationAnchors": [], "beatMentions": [], "beatPovOverrides": [],
        })),
    )?;
    Ok(())
}

/// The Feed head must describe the row, or the next save of a marked scene is refused.
fn assert_foreshadow_head_matches_row(db: &Database) -> Result<()> {
    db.with_conn(|conn| {
        let key = json!({"kind": "foreshadow", "foreshadowId": "f"});
        let identity = crate::canonical_feed_snapshots::object_key_identity(&key)?;
        let row =
            crate::canonical_feed_snapshots::canonical_foreshadow_snapshot(conn, PROJECT, "f")?;
        let head = crate::narrative_extraction::change_feed::previous_event_after_state(
            conn, PROJECT, &identity,
        )?;
        assert_eq!(
            head.and_then(|(_, digest)| digest),
            Some(crate::narrative_extraction::change_feed::narrative_snapshot_digest(&row)?)
        );
        Ok(())
    })
}

#[test]
fn a_foreshadow_stays_writable_after_either_of_its_scenes_is_deleted() -> Result<()> {
    for (kept, gone) in [("setup", "payoff"), ("payoff", "setup")] {
        for through_folder in [false, true] {
            let db = db()?;
            create_node(&db, "scene", "scene", None, "a0")?;
            create_node(&db, "folder", "folder", None, "a1")?;
            create_node(
                &db,
                "other",
                "scene",
                through_folder.then_some("folder"),
                "a2",
            )?;
            create_foreshadow(&db)?;
            save_marked(&db, "scene", kept, 1)?;
            save_marked(&db, "other", gone, 1)?;
            delete_node(&db, if through_folder { "folder" } else { "other" })?;
            assert_foreshadow_head_matches_row(&db)?;
            save_marked(&db, "scene", kept, 3)?;
        }
    }
    Ok(())
}

/// The Undo of a tree deletion re-creates each node, parents first, through the create command.
fn recreate(
    db: &Database,
    deleted: &Value,
    id: &str,
    kind: &str,
    parent: Option<&str>,
    order: &str,
) -> Result<()> {
    let undo = replay_context(NarrativeChangeOrigin::Undo, deleted);
    tree::tree_node_create_wire_with_authority(
        db,
        dto(wire(
            &undo,
            json!({
                "id": id, "nodeType": kind, "title": id, "sortOrder": order, "parentId": parent,
                "content": (kind == "scene").then_some(DOC),
                "canonicalPayload": {"parentId": parent, "sortOrder": order, "title": id},
            }),
        )),
        Some(undo),
    )?;
    Ok(())
}

#[test]
fn a_foreshadow_stays_writable_through_undo_and_redo_of_a_scene_deletion() -> Result<()> {
    for (kept, gone) in [("setup", "payoff"), ("payoff", "setup")] {
        for through_folder in [false, true] {
            let db = db()?;
            let parent = through_folder.then_some("folder");
            let target = if through_folder { "folder" } else { "other" };
            create_node(&db, "scene", "scene", None, "a0")?;
            create_node(&db, "folder", "folder", None, "a1")?;
            create_node(&db, "other", "scene", parent, "a2")?;
            create_foreshadow(&db)?;
            save_marked(&db, "scene", kept, 1)?;
            save_marked(&db, "other", gone, 1)?;
            let deleted = delete_node(&db, target)?;
            if through_folder {
                recreate(&db, &deleted, "folder", "folder", None, "a1")?;
            }
            recreate(&db, &deleted, "other", "scene", parent, "a2")?;
            save_marked(&db, "scene", kept, 3)?;
            // The restored body brings its mark back on the next save.
            save_marked(&db, "other", gone, 5)?;
            let redo = replay_context(NarrativeChangeOrigin::Redo, &deleted);
            tree::tree_node_delete_with_authority(
                &db,
                dto(wire(
                    &redo,
                    json!({"nodeId": target, "canonicalPayload": {"id": target}}),
                )),
                Some(redo),
            )?;
            assert_foreshadow_head_matches_row(&db)?;
            save_marked(&db, "scene", kept, 5)?;
        }
    }
    Ok(())
}

/// What the user can do with a deleted Scene in the Trash leaves the other side writable.
#[test]
fn a_foreshadow_stays_writable_whatever_happens_to_the_scene_in_the_trash() -> Result<()> {
    for (kept, gone) in [("setup", "payoff"), ("payoff", "setup")] {
        for action in ["discard", "empty", "restore"] {
            let db = db()?;
            create_node(&db, "scene", "scene", None, "a0")?;
            create_node(&db, "other", "scene", None, "a1")?;
            create_foreshadow(&db)?;
            save_marked(&db, "scene", kept, 1)?;
            save_marked(&db, "other", gone, 1)?;
            delete_node(&db, "other")?;
            let record = json!({
                "originalId": "other", "title": "other", "body": DOC, "beats": "[]",
                "povCharacterId": null, "folderHintId": null, "folderHintName": null,
                "metadata": {"synopsis": "", "status": "draft", "nodeType": "scene",
                    "locationId": null, "sortOrder": "a1", "storyTimeOrder": null,
                    "storyTimeLabel": null},
                "charCount": 0,
            });
            crate::trash_bin::create(
                &db,
                dto(json!({
                    "id": "trashed", "projectId": PROJECT, "kind": "structure-item",
                    "subKind": "scene", "originSceneId": null, "originCodexId": null,
                    "previewText": "x", "previewMeta": null, "payload": record.to_string(),
                    "charCount": 0, "isInteresting": true, "deletedAt": NOW,
                })),
            )?;
            match action {
                "discard" => crate::trash_bin::delete(&db, "trashed".to_owned())?,
                "empty" => crate::trash_bin::clear_all(&db, PROJECT.to_owned())?,
                _ => {
                    crate::trash_bin::restore(
                        &db,
                        dto(json!({
                            "requestId": "restore-trashed", "sessionId": SESSION,
                            "projectId": PROJECT, "itemId": "trashed",
                        })),
                    )?;
                }
            }
            assert_foreshadow_head_matches_row(&db)?;
            save_marked(&db, "scene", kept, 3)?;
        }
    }
    Ok(())
}

#[test]
fn a_foreshadow_stays_writable_after_its_linked_entry_is_removed() -> Result<()> {
    for removal in ["delete", "agent-delete", "undo-creation"] {
        let db = db()?;
        // AI may only delete an entry it owns.
        let author = if removal == "agent-delete" {
            tests::renderer_agent_context("agent-create", "agent-create")
        } else {
            human()
        };
        let created = create_codex(&db, "character", author)?;
        create_node(&db, "scene", "scene", None, "a0")?;
        create_foreshadow(&db)?;
        let mut link = foreshadow_context();
        link["foreshadowId"] = json!("f");
        link["codexId"] = json!("codex");
        link["baseVersion"] = json!(foreshadow_version(&db)?);
        crate::foreshadow::link_codex(&db, dto(link))?;
        save_marked(&db, "scene", "setup", 1)?;
        match removal {
            "delete" => {
                delete_codex(&db, human())?;
            }
            "agent-delete" => {
                delete_codex(
                    &db,
                    tests::renderer_agent_context("agent-delete", "agent-delete"),
                )?;
            }
            _ => {
                // The link was added after the creation, so the Undo keeps the entry.
                let refused = journal(&db, &created, "undo").expect_err("linked entry is kept");
                assert!(
                    refused
                        .to_string()
                        .starts_with("CODEX_HISTORY_CONTENT_ADDED:"),
                    "{refused}"
                );
            }
        }
        assert_foreshadow_head_matches_row(&db)?;
        save_marked(&db, "scene", "setup", 3)?;
    }
    Ok(())
}

fn restore_linked_item(db: &Database, kind: &str, body: Value, receipt: &Value) -> Result<String> {
    crate::trash_bin::create(
        db,
        dto(json!({
            "id": "trashed", "projectId": PROJECT, "kind": "structure-item", "subKind": kind,
            "previewText": "title", "payload": body.to_string(), "charCount": 0,
            "isInteresting": true, "linkReceiptId": receipt["receiptId"],
        })),
    )?;
    let result = crate::trash_bin::restore(
        db,
        dto(json!({
            "requestId": "restore-trashed", "sessionId": SESSION,
            "projectId": PROJECT, "itemId": "trashed",
        })),
    )?;
    assert!(result.broken_links.is_empty(), "{:?}", result.broken_links);
    Ok(result.new_id)
}

#[test]
fn 場面の復元と取り消しで開示の指定と権限を保ち出来事を編集できる() -> Result<()> {
    for undo in [false, true] {
        let db = db()?;
        create_node(&db, "scene", "scene", None, "a0")?;
        create_event(&db, "event", json!({"revealSceneId": "scene"}))?;
        let context = human();
        let author = dto(wire(
            &context,
            json!({
                "eventId": "event", "baseVersion": stamp(&db, "events", "event")?.0,
                "authorRevealSceneId": "scene",
            }),
        ));
        agent_event_update_with_authority_impl(&db, author, context)?;
        let event = || db.with_conn(|conn| collect_event_snapshot(conn, "event"));
        let authority = || {
            db.execute(
                "SELECT * FROM narrative_field_authority WHERE project_id = ?1
                 ORDER BY entity_kind, entity_id, field_path",
                &[json!(PROJECT)],
                "all",
            )
        };
        let mut expected = event()?;
        // 開示の欄を戻すと、普通の編集と同じく版と更新日時が進む。
        let advance = |expected: &mut Value| -> Result<()> {
            let version = expected["eventData"]["version"].as_i64().expect("version");
            expected["eventData"]["version"] = json!(version + 1);
            expected["eventData"]["updatedAt"] = event()?["eventData"]["updatedAt"].clone();
            Ok(())
        };
        let remove = |context: RendererCanonicalWriteContext| {
            tree::tree_node_delete_wire_with_authority(
                &db,
                dto(wire(
                    &context,
                    json!({"nodeId": "scene", "collectLinks": true, "canonicalPayload": {"id": "scene"}}),
                )),
                Some(context),
            )
        };
        let deleted = remove(human())?;
        let before = authority()?;
        assert!(!before.is_empty());
        let receipt = &deleted["sceneLinkSnapshots"][0];
        assert_eq!(receipt["sceneId"], "scene");
        assert_eq!(receipt["count"], 2);
        let scene = if undo {
            let recreate = |receipt: &Value| -> Result<()> {
                let context = replay_context(NarrativeChangeOrigin::Undo, &deleted);
                tree::tree_node_create_wire_with_authority(
                    &db,
                    dto(wire(
                        &context,
                        json!({
                            "id": "scene", "nodeType": "scene", "title": "scene", "sortOrder": "a0",
                            "content": DOC, "linkReceiptId": receipt["receiptId"],
                            "canonicalPayload": {"parentId": null, "sortOrder": "a0", "title": "scene"},
                        }),
                    )),
                    Some(context),
                )?;
                Ok(())
            };
            recreate(receipt)?;
            advance(&mut expected)?;
            assert_eq!(event()?, expected);
            assert_eq!(authority()?, before);
            let redo = remove(replay_context(NarrativeChangeOrigin::Redo, &deleted))?;
            let next = &redo["sceneLinkSnapshots"][0];
            assert_eq!(next["count"], 2);
            assert_ne!(next["receiptId"], receipt["receiptId"]);
            assert!(event()?["eventData"]["authorRevealSceneId"].is_null());
            recreate(next)?;
            "scene".to_string()
        } else {
            restore_linked_item(
                &db,
                "scene",
                json!({"originalId": "scene", "title": "scene", "body": DOC, "beats": "[]"}),
                receipt,
            )?
        };
        advance(&mut expected)?;
        expected["eventData"]["revealSceneId"] = json!(scene);
        expected["eventData"]["authorRevealSceneId"] = json!(scene);
        assert_eq!(event()?, expected);
        assert_eq!(authority()?, before);
        edit_event(&db, "event", human(), "manual")?;
        delete_event(&db, "event")?;
        patch_node(&db, &scene, json!({"title": "Edited"}))?;
        delete_node(&db, &scene)?;
    }
    Ok(())
}

#[test]
fn 画面を介さない取り消しでは開示の指定を件数で返す() -> Result<()> {
    let db = db()?;
    create_node(&db, "scene", "scene", None, "a0")?;
    create_event(&db, "event", json!({"revealSceneId": "scene"}))?;
    let context = human();
    agent_event_update_with_authority_impl(
        &db,
        dto(wire(
            &context,
            json!({
                "eventId": "event", "baseVersion": stamp(&db, "events", "event")?.0,
                "authorRevealSceneId": "scene",
            }),
        )),
        context,
    )?;
    let context = human();
    let deleted = tree::tree_node_delete_wire_with_authority(
        &db,
        dto(wire(
            &context,
            json!({"nodeId":"scene", "collectLinks":true}),
        )),
        Some(context),
    )?;
    let context = replay_context(NarrativeChangeOrigin::Undo, &deleted);
    let result = tree::tree_node_create_wire_with_authority(
        &db,
        dto(wire(
            &context,
            json!({
                "id":"scene", "nodeType":"scene", "title":"scene", "sortOrder":"a0",
                "content":DOC, "linkReceiptId":deleted["sceneLinkSnapshots"][0]["receiptId"],
            }),
        )),
        None,
    )?;
    let event = db.with_conn(|conn| collect_event_snapshot(conn, "event"))?;
    assert!(event["eventData"]["authorRevealSceneId"].is_null());
    assert!(event["eventData"]["revealSceneId"].is_null());
    assert_eq!(
        result["skippedLinks"],
        json!([
            {"kind":"authorReveal","reason":"notRestored","count":1},
            {"kind":"reveal","reason":"notRestored","count":1},
        ])
    );
    Ok(())
}

#[test]
fn 項目の復元と取り消しの後に出来事と伏線と関係と詳細値を編集できる() -> Result<()> {
    for undo in [false, true] {
        let db = db()?;
        create_codex(&db, "character", human())?;
        let context = human();
        renderer_codex_create_impl(
            &db,
            dto(wire(
                &context,
                json!({
                    "entryId": "peer", "typeSlug": "character", "name": "Peer", "authorshipSpans": [],
                }),
            )),
            context,
        )?;
        let mutate = |fields: Value| {
            let context = human();
            crate::codex_writes::renderer_codex_mutate_impl(
                &db,
                dto(wire(&context, fields)),
                context,
            )
        };
        mutate(json!({
            "operation": "relation.create", "relationId": "link", "fromCodexId": "peer",
            "toCodexId": "codex", "label": "Friends", "directionality": "symmetric",
        }))?;
        mutate(json!({
            "operation": "detail.definition.create", "definitionId": "field",
            "typeSlug": "character", "name": "Hobby",
        }))?;
        mutate(json!({
            "operation": "detail.value.upsert", "entryId": "codex", "definitionId": "field",
            "value": "Sport", "valueId": "value",
        }))?;
        create_event(&db, "event", json!({"participantCodexIds": ["codex"]}))?;
        create_foreshadow(&db)?;
        let mut link = foreshadow_context();
        link["foreshadowId"] = json!("f");
        link["codexId"] = json!("codex");
        link["baseVersion"] = json!(foreshadow_version(&db)?);
        crate::foreshadow::link_codex(&db, dto(link))?;
        let context = human();
        let fields = wire(
            &context,
            json!({
                "entryId": "codex", "baseVersion": stamp(&db, "codex_entries", "codex")?.0,
                "collectLinks": true,
            }),
        );
        let deleted = renderer_codex_delete_wire_impl(&db, dto(fields.clone()), context.clone())?;
        // ゴミ箱に記録する前の再送は、空の段階・付箋を返さない。
        assert!(renderer_codex_delete_wire_impl(&db, dto(fields), context)
            .unwrap_err()
            .to_string()
            .contains("CODEX_DELETE_SNAPSHOT_UNAVAILABLE"));
        let receipt = &deleted["linkSnapshot"];
        assert_eq!(receipt["count"], 4);
        let entry = if undo {
            let context = replay_context(NarrativeChangeOrigin::Undo, &deleted);
            renderer_codex_create_wire_impl(
                &db,
                dto(wire(
                    &context,
                    json!({
                        "entryId": "codex", "typeSlug": "character", "name": "Codex",
                        "authorshipSpans": [], "linkReceiptId": receipt["receiptId"],
                    }),
                )),
                context,
            )?;
            "codex".to_string()
        } else {
            restore_linked_item(
                &db,
                "codex-entry",
                json!({"originalId": "codex", "category": "character", "name": "Codex", "contextMode": "mentioned"}),
                receipt,
            )?
        };
        let (relation, version) = db.with_conn(|conn| {
            let event = collect_event_snapshot(conn, "event")?;
            assert_eq!(event["participants"][0]["codexEntryId"], entry);
            let f =
                crate::canonical_feed_snapshots::canonical_foreshadow_snapshot(conn, PROJECT, "f")?;
            assert_eq!(f["codexEntryIds"], json!([entry]));
            let detail = crate::canonical_feed_snapshots::canonical_codex_detail_snapshot(
                conn, PROJECT, &entry, "field",
            )?;
            assert_eq!(detail["value"], "Sport");
            let relation: String = conn.query_row(
                "SELECT id FROM codex_relations WHERE from_codex_id = 'peer' AND to_codex_id = ?1",
                [&entry],
                |r| r.get(0),
            )?;
            let edge = crate::canonical_feed_snapshots::canonical_codex_relation_snapshot(
                conn, PROJECT, &relation,
            )?;
            for (key, row) in [
                (
                    json!({"kind": "codex-relation", "relationId": relation}),
                    &edge,
                ),
                (
                    json!({"kind": "codex-detail-value", "valueId": detail["id"]}),
                    &detail,
                ),
            ] {
                let identity = crate::canonical_feed_snapshots::object_key_identity(&key)?;
                let head = crate::narrative_extraction::change_feed::previous_event_after_state(
                    conn, PROJECT, &identity,
                )?;
                assert_eq!(
                    head,
                    Some((
                        row["version"].as_i64(),
                        Some(narrative_snapshot_digest(row)?)
                    ))
                );
            }
            Ok((relation, detail["version"].clone()))
        })?;
        assert_foreshadow_head_matches_row(&db)?;
        edit_event(&db, "event", human(), "manual")?;
        delete_event(&db, "event")?;
        let mut patch = foreshadow_context();
        patch["title"] = json!("Edited");
        patch["baseVersion"] = json!(foreshadow_version(&db)?);
        crate::foreshadow::update(&db, "f".into(), dto(patch))?;
        let mut remove = foreshadow_context();
        remove["id"] = json!("f");
        remove["baseVersion"] = json!(foreshadow_version(&db)?);
        crate::foreshadow::delete(&db, dto(remove))?;
        mutate(json!({"operation": "relation.delete", "relationId": relation}))?;
        mutate(json!({
            "operation": "detail.value.upsert", "entryId": entry, "definitionId": "field",
            "value": "Reading", "baseVersion": version,
        }))?;
        let context = human();
        renderer_codex_update_impl(
            &db,
            dto(wire(
                &context,
                json!({
                    "entryId": entry, "baseVersion": stamp(&db, "codex_entries", &entry)?.0, "name": "Edited",
                }),
            )),
            context,
        )?;
        let context = human();
        renderer_codex_delete_impl(
            &db,
            dto(wire(
                &context,
                json!({
                    "entryId": entry, "baseVersion": stamp(&db, "codex_entries", &entry)?.0,
                }),
            )),
            context,
        )?;
        assert!(db
            .execute(
                "SELECT id FROM codex_detail_values WHERE entry_id = ?1",
                &[json!(entry)],
                "all"
            )?
            .is_empty());
    }
    Ok(())
}

#[test]
fn 新しい相手に結んだ関係をやり直しでも控える() -> Result<()> {
    let db = db()?;
    create_codex(&db, "character", human())?;
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO codex_entries(id, project_id, type) VALUES ('peer',?1,'character')",
            [PROJECT],
        )?;
        conn.execute(
            "INSERT INTO codex_relations(id,project_id,from_codex_id,to_codex_id,label)
                      VALUES ('r',?1,'codex','peer','Friends')",
            [PROJECT],
        )?;
        Ok(())
    })?;
    let remove = |context: RendererCanonicalWriteContext| {
        renderer_codex_delete_wire_impl(
            &db,
            dto(wire(
                &context,
                json!({
                    "entryId":"codex", "baseVersion":stamp(&db,"codex_entries","codex")?.0,
                    "collectLinks":true,
                }),
            )),
            context,
        )
    };
    let deleted = remove(human())?;
    let peer = db.with_conn(|conn| {
        let receipt =
            crate::trash_bin::links::capture(conn, PROJECT, "codex-entry", "peer", "journal")?;
        conn.execute("DELETE FROM codex_entries WHERE id='peer'", [])?;
        Ok(receipt)
    })?;
    let new_id = restore_linked_item(
        &db,
        "codex-entry",
        json!({
            "originalId":"peer", "category":"character", "name":"Peer", "contextMode":"mentioned",
        }),
        &peer,
    )?;
    let mut current = deleted.clone();
    for _ in 0..2 {
        let context = replay_context(NarrativeChangeOrigin::Undo, &deleted);
        renderer_codex_create_wire_impl(
            &db,
            dto(wire(
                &context,
                json!({
                    "entryId":"codex", "name":"Codex", "typeSlug":"character", "authorshipSpans":[],
                    "linkReceiptId":current["linkSnapshot"]["receiptId"],
                }),
            )),
            context,
        )?;
        assert_eq!(
            db.execute(
                "SELECT to_codex_id FROM codex_relations WHERE id='r'",
                &[],
                "get"
            )?[0]["to_codex_id"],
            new_id
        );
        current = remove(replay_context(NarrativeChangeOrigin::Redo, &deleted))?;
        assert_eq!(current["linkSnapshot"]["count"], 1);
    }
    Ok(())
}

#[test]
fn 削除で読めない関連を数えて出来事の編集を続けられる() -> Result<()> {
    let db = db()?;
    create_codex(&db, "character", human())?;
    create_event(&db, "event", json!({"participantCodexIds": ["codex"]}))?;
    db.with_conn(|conn| {
        conn.execute(
            "UPDATE event_participants SET role = x'FF' WHERE event_id='event'",
            [],
        )?;
        conn.execute(
            "INSERT INTO codex_relations (id,project_id,from_codex_id,to_codex_id)
             VALUES (x'FF',?1,'codex','codex'),(CAST(x'FF' AS TEXT),?1,'codex','codex')",
            [PROJECT],
        )?;
        conn.execute(
            "INSERT INTO codex_detail_definitions (id, project_id, type_slug, name)
             VALUES ('field', ?1, 'character', 'Hobby')",
            [PROJECT],
        )?;
        conn.execute(
            "INSERT INTO codex_detail_values (id, entry_id, definition_id, value)
             VALUES ('detail', 'codex', 'field', x'FF')",
            [],
        )?;
        Ok(())
    })?;
    let context = human();
    let fields = wire(
        &context,
        json!({
            "entryId": "codex", "baseVersion": stamp(&db, "codex_entries", "codex")?.0,
            "collectLinks": true,
        }),
    );
    let deleted = renderer_codex_delete_wire_impl(&db, dto(fields), context)?;
    assert_eq!(deleted["linkSnapshot"]["count"], 0);
    assert_eq!(deleted["linkSnapshot"]["unreadable"], 4);
    edit_event(&db, "event", human(), "manual")?;
    Ok(())
}

#[test]
fn 収集の指定がない削除では控えを作らない() -> Result<()> {
    let db = db()?;
    create_codex(
        &db,
        "character",
        tests::renderer_agent_context("create", "create"),
    )?;
    let deleted = delete_codex(&db, tests::renderer_agent_context("delete", "delete"))?;
    assert!(deleted.get("linkSnapshot").is_none());
    create_node(&db, "scene", "scene", None, "a0")?;
    assert!(delete_node(&db, "scene")?
        .get("sceneLinkSnapshots")
        .is_none());
    create_snippet(&db, "snippet", None)?;
    edit_and_delete_snippet(&db, "snippet")?;
    db.with_conn(|conn| {
        let count: i64 = conn.query_row("SELECT COUNT(*) FROM trash_link_snapshots", [], |r| {
            r.get(0)
        })?;
        assert_eq!(count, 0);
        Ok(())
    })
}

#[path = "chat_source_unlink_feed_tests.rs"]
mod chat_source_unlink_feed_tests;

#[path = "schema_cascade_feed_pin_tests.rs"]
mod schema_cascade_feed_pin_tests;

#[path = "schema_cascade_feed_run_tests.rs"]
mod schema_cascade_feed_run_tests;

#[test]
fn 一括編集の後に項目を削除して復元しても一括編集を取り消してやり直せる() -> Result<()> {
    for undo in [false, true] {
        let db = db()?;
        create_codex(&db, "character", human())?;
        create_event(&db, "event", json!({"participantCodexIds": ["codex"]}))?;
        let bulk = crate::chronicle_bulk::agent_chronicle_bulk_mutate_impl(
            &db,
            dto(json!({
                "requestId": "bulk", "projectId": PROJECT, "sessionId": SESSION, "surface": "manual",
                "operations": [{
                    "kind": "eventSetDate", "eventId": "event",
                    "baseVersion": stamp(&db, "events", "event")?.0,
                    "startTime": 30, "startGranularity": "day", "endGranularity": "none",
                }],
            })),
        )?;
        let start = |db: &Database| -> Result<i64> {
            db.with_conn(|conn| {
                Ok(
                    conn.query_row("SELECT start_time FROM events WHERE id='event'", [], |r| {
                        r.get(0)
                    })?,
                )
            })
        };
        let context = human();
        let deleted = renderer_codex_delete_wire_impl(
            &db,
            dto(wire(
                &context,
                json!({
                    "entryId": "codex", "baseVersion": stamp(&db, "codex_entries", "codex")?.0,
                    "collectLinks": true,
                }),
            )),
            context,
        )?;
        let receipt = &deleted["linkSnapshot"];
        if undo {
            let context = replay_context(NarrativeChangeOrigin::Undo, &deleted);
            renderer_codex_create_wire_impl(
                &db,
                dto(wire(
                    &context,
                    json!({
                        "entryId": "codex", "typeSlug": "character", "name": "Codex",
                        "authorshipSpans": [], "linkReceiptId": receipt["receiptId"],
                    }),
                )),
                context,
            )?;
        } else {
            restore_linked_item(
                &db,
                "codex-entry",
                json!({"originalId": "codex", "category": "character", "name": "Codex", "contextMode": "mentioned"}),
                receipt,
            )?;
        }
        journal(&db, &bulk, "undo")?;
        assert_eq!(start(&db)?, 10);
        journal(&db, &bulk, "redo")?;
        assert_eq!(start(&db)?, 30);
        journal(&db, &bulk, "undo")?;
        assert_eq!(start(&db)?, 10);
    }
    Ok(())
}

#[test]
fn 削除と復元の間と前の編集を取り消してやり直しても復元した開示は保たれる() -> Result<()> {
    let db = db()?;
    create_node(&db, "scene", "scene", None, "a0")?;
    create_event(&db, "event", json!({"revealSceneId": "scene"}))?;
    let retitle = |title: &str| -> Result<Value> {
        let context = human();
        agent_event_update_with_authority_impl(
            &db,
            dto(wire(
                &context,
                json!({
                    "eventId": "event", "baseVersion": stamp(&db, "events", "event")?.0,
                    "title": title,
                }),
            )),
            context,
        )
    };
    let earlier = retitle("前の編集")?;
    let context = human();
    let deleted = tree::tree_node_delete_wire_with_authority(
        &db,
        dto(wire(
            &context,
            json!({"nodeId":"scene", "collectLinks":true}),
        )),
        Some(context),
    )?;
    let between = retitle("間の編集")?;
    // 一括編集の写しと、読めない行。
    db.with_conn(|conn| {
        Ok(conn.execute_batch(
            r#"INSERT INTO undo_journal(id,project_id,surface,entity_kind,entity_id,op_kind,
                 before_json,after_json,base_version,result_version) VALUES
               ('bulk','reference-feed','manual','chronicle_bulk','bulk','update',
                '{"events":[{"kind":"eventDelete","eventId":"event","snapshot":{"eventData":{"id":"event","revealSceneId":null},"participants":[]},"lastVersion":0}],"scenes":[]}',
                NULL,0,0),
               ('broken','reference-feed','manual','event','event','update','{','{',99,99);"#,
        )?)
    })?;
    let new_id = restore_linked_item(
        &db,
        "scene",
        json!({"originalId": "scene", "title": "scene", "body": DOC}),
        &deleted["sceneLinkSnapshots"][0],
    )?;
    let reveal = |sql: &str| -> Result<Option<String>> {
        db.with_conn(|conn| Ok(conn.query_row(sql, [], |row| row.get(0))?))
    };
    let current = "SELECT reveal_scene_id FROM events WHERE id='event'";
    assert_eq!(reveal(current)?.as_deref(), Some(new_id.as_str()));
    assert_eq!(
        reveal(
            "SELECT json_extract(before_json,'$.events[0].snapshot.eventData.revealSceneId')
               FROM undo_journal WHERE id='bulk'"
        )?
        .as_deref(),
        Some(new_id.as_str())
    );

    for (edit, direction) in [
        (&between, "undo"),
        (&between, "redo"),
        (&between, "undo"),
        (&earlier, "undo"),
        (&earlier, "redo"),
    ] {
        journal(&db, edit, direction)?;
        assert_eq!(
            reveal(current)?.as_deref(),
            Some(new_id.as_str()),
            "{direction}"
        );
    }
    Ok(())
}
