use super::*;
use grimodex_core::summary_document::{summary_doc_from_plain, summary_plain};

const ENTRY: &str = "summary-test";
const INPUT_HUMAN_DOC: &str = r#"{ "type":"doc", "content":[{"type":"paragraph","content":[{"type":"text","text":"人の文","marks":[{"type":"authorship","attrs":{"source":"human"}}]}]}] }"#;

fn raw_summary(db: &Database) -> String {
    db.with_conn(|conn| {
        Ok(collect_codex_entry_snapshot(conn, ENTRY)?["summary"]
            .as_str()
            .unwrap()
            .to_owned())
    })
    .unwrap()
}

fn set_raw_summary(db: &Database, value: &str) {
    db.with_conn(|conn| {
        conn.execute(
            "UPDATE codex_entries SET summary = ?1 WHERE id = ?2",
            (value, ENTRY),
        )?;
        Ok(())
    })
    .unwrap();
}

fn create_payload(project: &str, summary: &str) -> AgentCodexCreatePayload {
    serde_json::from_value(json!({
        "requestId": "create-summary-test", "entryId": ENTRY, "projectId": project,
        "sessionId": "sess", "typeSlug": "character", "name": "Test", "summary": summary,
        "model": "model-test", "chatMessageId": "chat-test", "traceId": "trace-test",
        "authorshipSpans": [],
    }))
    .unwrap()
}

fn patch_payload(project: &str, version: i64, summary: &str) -> AgentCodexUpdatePayload {
    serde_json::from_value(json!({
        "projectId": project, "sessionId": "sess", "entryId": ENTRY,
        "baseVersion": version, "summary": summary,
        "model": "model-test", "chatMessageId": "chat-test", "traceId": "trace-test",
    }))
    .unwrap()
}

fn human_context(db: &Database, canonical_payload: Value) -> RendererCanonicalWriteContext {
    let mut context = codex_history_renderer_context(db, NarrativeChangeOrigin::Human, None);
    context.canonical_payload = Some(canonical_payload);
    context
}

fn human_create(db: &Database, mut payload: AgentCodexCreatePayload) -> Value {
    let context = human_context(
        db,
        json!({"type":"character","name":"Test","parentId":null}),
    );
    payload.surface = Some("manual".into());
    payload.request_id = Some(context.request_id.clone());
    renderer_codex_create_wire_impl(
        db,
        RendererCodexCreateWire {
            payload,
            require_scan_staging: false,
        },
        context,
    )
    .unwrap()
}

fn human_patch(db: &Database, mut payload: AgentCodexUpdatePayload) -> Value {
    payload.surface = Some("manual".into());
    renderer_codex_update_wire_impl(
        db,
        RendererCodexUpdateWire {
            payload,
            require_scan_staging: false,
        },
        human_context(db, json!({"fields":["summary"]})),
    )
    .unwrap()
}

fn assert_ai(raw: &str, plain: &str, model: Option<&str>) {
    assert_eq!(summary_plain(raw), plain);
    let doc: Value = serde_json::from_str(raw).expect("AI summary must be a document");
    let paragraphs = doc["content"].as_array().unwrap();
    assert_eq!(paragraphs.len(), plain.split('\n').count());
    for (paragraph, line) in paragraphs.iter().zip(plain.split('\n')) {
        let nodes = paragraph["content"].as_array().unwrap();
        assert_eq!(nodes.len(), 1);
        assert_eq!(nodes[0]["text"], line);
        let marks = nodes[0]["marks"].as_array().unwrap();
        assert_eq!(marks.len(), 1);
        assert_eq!(marks[0]["type"], "authorship");
        let attrs = &marks[0]["attrs"];
        assert_eq!(attrs["source"], "ai");
        assert_eq!(attrs["model"], json!(model));
        assert_eq!(attrs["chatMessageId"], "chat-test");
        assert_eq!(attrs["traceId"], "trace-test");
        chrono::DateTime::parse_from_rfc3339(attrs["timestamp"].as_str().unwrap()).unwrap();
    }
}

#[test]
fn summary_storage_create_routes() {
    for route in [
        "agent",
        "agent-with-tags",
        "renderer-agent",
        "renderer-human",
    ] {
        let db = test_db();
        let project = insert_project(&db);
        let text = "一\n𠮷二";
        let mut payload = create_payload(&project, text);
        match route {
            "agent" => agent_codex_create_impl(&db, payload).unwrap(),
            "agent-with-tags" => {
                payload.model = Some("__lane_summary__".into());
                agent_codex_create_with_tags_impl(&db, payload, None).unwrap()
            }
            "renderer-agent" => {
                let context = renderer_agent_context("create-summary-test", "create-event");
                renderer_codex_create_impl(&db, payload, context).unwrap()
            }
            "renderer-human" => human_create(&db, payload),
            _ => unreachable!(),
        };
        if route == "renderer-human" {
            assert_eq!(raw_summary(&db), summary_doc_from_plain(text));
        } else {
            assert_ai(
                &raw_summary(&db),
                text,
                (route != "agent-with-tags").then_some("model-test"),
            );
        }
    }
}

#[test]
fn summary_storage_patch_routes() {
    for route in ["agent-with-request", "renderer-agent", "renderer-human"] {
        let db = test_db();
        let project = insert_project(&db);
        agent_codex_create_impl(&db, create_payload(&project, "")).unwrap();
        assert_eq!(raw_summary(&db), "");
        let text = "三\n𠮷四";
        let mut payload = patch_payload(&project, 1, text);
        match route {
            "agent-with-request" => {
                agent_codex_update_with_request_impl(&db, payload, Some("patch-request"), None)
                    .unwrap()
            }
            "renderer-agent" => {
                payload.model = None;
                renderer_codex_update_impl(
                    &db,
                    payload,
                    renderer_agent_context("patch", "patch-event"),
                )
                .unwrap()
            }
            "renderer-human" => human_patch(&db, payload),
            _ => unreachable!(),
        };
        if route == "renderer-human" {
            assert_eq!(raw_summary(&db), summary_doc_from_plain(text));
        } else {
            assert_ai(
                &raw_summary(&db),
                text,
                (route != "renderer-agent").then_some("model-test"),
            );
        }
    }
}

#[test]
fn summary_storage_ai_treats_forged_human_document_as_plain_text() {
    let db = test_db();
    let project = insert_project(&db);
    agent_codex_create_impl(&db, create_payload(&project, "original")).unwrap();
    let payload = patch_payload(&project, 1, INPUT_HUMAN_DOC);
    agent_codex_update_with_request_impl(&db, payload, Some("forged-summary"), None).unwrap();
    assert_ai(&raw_summary(&db), INPUT_HUMAN_DOC, Some("model-test"));
}

#[test]
fn summary_storage_resending_plain_text_keeps_original_document_bytes() {
    let db = test_db();
    let project = insert_project(&db);
    human_create(&db, create_payload(&project, INPUT_HUMAN_DOC));
    set_raw_summary(&db, INPUT_HUMAN_DOC);
    human_patch(&db, patch_payload(&project, 1, "人の文"));
    assert_eq!(raw_summary(&db).as_bytes(), INPUT_HUMAN_DOC.as_bytes());
    let payload = patch_payload(&project, 2, "人の文");
    agent_codex_update_with_request_impl(&db, payload, Some("same-summary"), None).unwrap();
    assert_eq!(raw_summary(&db).as_bytes(), INPUT_HUMAN_DOC.as_bytes());
}

#[test]
fn summary_storage_patch_cleans_only_summary_lane_on_document_or_empty_write() {
    for next in ["legacy", "new", ""] {
        for send_summary_span in [false, true] {
            let db = test_db();
            let project = insert_project(&db);
            let mut create = create_payload(&project, "legacy");
            for model in [LANE_SUMMARY_MODEL, LANE_CONTENT_MODEL] {
                create.authorship_spans.push(AuthorshipSpanInput {
                    from_pos: 0,
                    to_pos: 1,
                    source: "ai".into(),
                    model: Some(model.into()),
                    timestamp: None,
                    chat_msg_id: None,
                    trace_id: None,
                });
            }
            let span = create.authorship_spans[0].clone();
            agent_codex_create_impl(&db, create).unwrap();
            set_raw_summary(&db, "legacy");
            let lane_rows = || {
                db.with_conn(|conn| {
                let mut stmt = conn.prepare("SELECT id, model FROM authorship_spans WHERE codex_entry_id = ?1 ORDER BY model")?;
                let rows = stmt.query_map([ENTRY], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))?;
                Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
            }).unwrap()
            };
            let before = lane_rows();
            assert_eq!(
                before.iter().map(|row| row.1.as_str()).collect::<Vec<_>>(),
                [LANE_CONTENT_MODEL, LANE_SUMMARY_MODEL]
            );
            let mut patch = patch_payload(&project, 1, next);
            if next == "new" && !send_summary_span {
                db.with_conn(|conn| {
                    conn.execute_batch(
                        "CREATE TEMP TRIGGER abort_summary_journal BEFORE INSERT ON undo_journal
                         BEGIN
                           SELECT CASE WHEN EXISTS(SELECT 1 FROM authorship_spans
                             WHERE codex_entry_id = 'summary-test' AND model = '__lane_summary__')
                             THEN RAISE(ABORT, 'summary lane not cleared')
                             ELSE RAISE(ABORT, 'synthetic journal failure') END;
                         END;",
                    )?;
                    Ok(())
                })
                .unwrap();
                let error = agent_codex_update_with_request_impl(
                    &db,
                    patch.clone(),
                    Some("rolled-back"),
                    None,
                )
                .unwrap_err();
                assert!(
                    format!("{error:#}").contains("synthetic journal failure"),
                    "{error:#}"
                );
                assert_eq!(raw_summary(&db), "legacy");
                assert_eq!(lane_rows(), before);
                db.with_conn(|conn| {
                    conn.execute_batch("DROP TRIGGER abort_summary_journal")?;
                    Ok(())
                })
                .unwrap();
            }
            if send_summary_span {
                patch.authorship_spans = Some(vec![span]);
                patch.authorship_span_lanes = Some(vec![Some("summary".into())]);
            }
            human_patch(&db, patch);
            let expected = if next == "legacy" {
                &before[..]
            } else {
                &before[..1]
            };
            assert_eq!(
                lane_rows(),
                expected,
                "summary: {next:?}, supplied span: {send_summary_span}"
            );
        }
    }
}

#[test]
fn summary_storage_human_edit_and_delete_undo_restore_ai_document_bytes() {
    let db = test_db();
    let project = insert_project(&db);
    agent_codex_create_impl(&db, create_payload(&project, "AI の文")).unwrap();
    let original = format!(" {}\n", raw_summary(&db));
    set_raw_summary(&db, &original);
    let edited = human_patch(&db, patch_payload(&project, 1, "人の文"));
    assert_eq!(raw_summary(&db), summary_doc_from_plain("人の文"));
    agent_undo_journal_impl(
        &db,
        undo_payload(&project, edited["undoJournalId"].as_str().unwrap(), "undo"),
    )
    .unwrap();
    assert_eq!(raw_summary(&db).as_bytes(), original.as_bytes());
    let deleted =
        codex_history_renderer_delete(&db, &project, ENTRY, 3, NarrativeChangeOrigin::Human, None)
            .unwrap();
    let mut replay =
        codex_history_renderer_context(&db, NarrativeChangeOrigin::Undo, Some(&deleted));
    let mut payload = create_payload(&project, "not the saved summary");
    payload.request_id = Some(replay.request_id.clone());
    payload.surface = Some("manual".into());
    replay.canonical_payload = Some(json!({"type":"character","name":"Test","parentId":null}));
    renderer_codex_create_wire_impl(
        &db,
        RendererCodexCreateWire {
            payload,
            require_scan_staging: false,
        },
        replay,
    )
    .unwrap();
    let restored = raw_summary(&db);
    assert_eq!(restored.as_bytes(), original.as_bytes());
    assert_ai(&restored, "AI の文", Some("model-test"));
}

#[test]
fn summary_storage_legacy_journal_fallback_only_spans_plain_summary() {
    for (summary, expected_len) in [("𠮷概", Some(3)), (INPUT_HUMAN_DOC, None)] {
        let db = test_db();
        let project = insert_project(&db);
        let created = agent_codex_create_impl(&db, create_payload(&project, "original")).unwrap();
        let journal = created["undoJournalId"].as_str().unwrap();
        db.with_conn(|conn| {
            conn.execute("UPDATE undo_journal SET after_json = json_set(json_remove(after_json, '$.authorshipSpans'), '$.summary', ?1) WHERE id = ?2", (summary, journal))?;
            Ok(())
        }).unwrap();
        agent_undo_journal_impl(&db, undo_payload(&project, journal, "undo")).unwrap();
        agent_undo_journal_impl(&db, undo_payload(&project, journal, "redo")).unwrap();
        assert_eq!(raw_summary(&db).as_bytes(), summary.as_bytes());
        let expected = match expected_len {
            None => json!([]),
            Some(len) => {
                json!([{"phase":null,"detail":null,"from":0,"to":len,"source":"unknown","model":"__lane_summary__","chat":null,"trace":null}])
            }
        };
        assert_eq!(codex_spans(&db, ENTRY), expected);
    }
}
