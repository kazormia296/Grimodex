use super::*;
use grimodex_core::summary_document::{summary_doc_from_plain, summary_plain};

const EMPTY: &str = r#"{"type":"doc","content":[]}"#;

fn raw(db: &Database) -> String {
    codex_root_and_spans(db, ENTRY)["summary"]
        .as_str()
        .unwrap()
        .into()
}

fn check_ai(
    db: &Database,
    text: &str,
    model: Option<&str>,
    chat: Option<&str>,
    trace: Option<&str>,
) {
    let stored = raw(db);
    let doc: Value = serde_json::from_str(&stored).unwrap();
    assert_eq!(doc["type"], "doc");
    let time = db
        .with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT updated_at FROM codex_entries WHERE id = ?1",
                [ENTRY],
                |r| r.get::<_, String>(0),
            )?)
        })
        .unwrap();
    chrono::DateTime::parse_from_rfc3339(&time).unwrap();
    for (i, line) in text.split('\n').enumerate().filter(|(_, s)| !s.is_empty()) {
        let node = &doc["content"][i]["content"][0];
        assert_eq!(node["marks"][0]["type"], "authorship");
        let attrs = &node["marks"][0]["attrs"];
        assert_eq!(attrs["source"], "ai");
        assert_eq!(node["text"], line);
        assert_eq!(attrs["timestamp"], time);
        for (key, value) in [
            ("model", model),
            ("chatMessageId", chat),
            ("traceId", trace),
        ] {
            assert_eq!(attrs.get(key), Some(&json!(value)));
        }
    }
    assert_eq!(summary_plain(&stored), text);
}

fn create(project: &str, summary: Option<&str>) -> AgentCodexCreatePayload {
    let mut payload = tracked_codex_create_payload(project, ENTRY, "A", 0);
    payload.summary = summary.map(str::to_owned);
    payload.authorship_spans.clear();
    payload
}

#[test]
fn agent_create_marks_every_line_and_treats_json_as_text() {
    let db = test_db();
    let project = insert_project(&db);
    let mut payload = create(&project, Some(DOCUMENT));
    payload.model = Some("model".into());
    payload.chat_message_id = Some("message".into());
    payload.trace_id = Some("trace".into());
    agent_codex_create_impl(&db, payload).unwrap();
    check_ai(&db, DOCUMENT, Some("model"), Some("message"), Some("trace"));
}

#[test]
fn agent_update_keeps_null_keys_for_empty_and_lane_metadata() {
    for model in ["", LANE_CONTENT_MODEL, LANE_SUMMARY_MODEL] {
        let (db, project) = setup(None);
        let mut update = patch(&project, 1, EMPTY);
        update.model = Some(model.into());
        update.chat_message_id = Some(String::new());
        update.trace_id = Some(String::new());
        agent_codex_update_impl(&db, update).unwrap();
        check_ai(&db, EMPTY, None, None, None);
    }
}

fn wire_create(
    db: &Database,
    project: &str,
    text: Option<&str>,
    summary_form: Option<SummaryForm>,
    context: RendererCanonicalWriteContext,
) -> anyhow::Result<Value> {
    let mut payload = create(project, text);
    payload.request_id = Some(context.request_id.clone());
    payload.surface = Some("manual".into());
    renderer_codex_create_wire_impl(
        db,
        RendererCodexCreateWire {
            payload,
            summary_form,
            link_receipt_id: None,
            require_scan_staging: false,
        },
        context,
    )
}

fn wire(
    db: &Database,
    project: &str,
    version: i64,
    summary: Option<&str>,
    origin: NarrativeChangeOrigin,
    receipt: Option<&Value>,
) -> anyhow::Result<Value> {
    wire_form(db, project, version, summary, None, origin, receipt)
}

fn wire_form(
    db: &Database,
    project: &str,
    version: i64,
    summary: Option<&str>,
    summary_form: Option<SummaryForm>,
    origin: NarrativeChangeOrigin,
    receipt: Option<&Value>,
) -> anyhow::Result<Value> {
    let mut payload = patch(project, version, "");
    payload.summary = summary.map(str::to_owned);
    payload.surface = Some("manual".into());
    payload.authorship_spans = None;
    payload.authorship_span_lanes = None;
    renderer_codex_update_wire_impl(
        db,
        RendererCodexUpdateWire {
            payload,
            summary_form,
            require_scan_staging: false,
        },
        codex_history_renderer_context(db, origin, receipt),
    )
}

#[test]
fn wire_create_stores_text_and_documents() {
    let plain = summary_doc_from_plain("概要");
    for (input, form, expected) in [
        (None, None, String::new()),
        (Some("概要"), None, summary_doc_from_plain("概要")),
        (
            Some(plain.as_str()),
            Some(SummaryForm::Stored),
            summary_doc_from_plain("概要"),
        ),
    ] {
        let db = test_db();
        let project = insert_project(&db);
        wire_create(
            &db,
            &project,
            input,
            form,
            codex_history_renderer_context(&db, Human, None),
        )
        .unwrap();
        assert_eq!(raw(&db), expected);
    }
}

#[test]
fn wire_update_stores_text_and_documents() {
    let (db, project) = setup(Some("元値"));
    wire(&db, &project, 1, Some("別"), Human, None).unwrap();
    assert_eq!(raw(&db), summary_doc_from_plain("別"));
    wire_form(
        &db,
        &project,
        2,
        Some(&summary_doc_from_plain("概要")),
        Some(SummaryForm::Stored),
        Human,
        None,
    )
    .unwrap();
    assert_eq!(raw(&db), summary_doc_from_plain("概要"));
}

fn physical(db: &Database) -> Value {
    db.with_conn(|conn| {
        let raw: String = conn.query_row(
            "SELECT json_group_array(json_array(model,id,timestamp)) FROM
             (SELECT * FROM authorship_spans WHERE codex_entry_id=?1 ORDER BY model,id)",
            [ENTRY],
            |r| r.get(0),
        )?;
        Ok(serde_json::from_str(&raw)?)
    })
    .unwrap()
}

#[test]
fn wire_documents_compare_normalized_bytes_including_mark_edits() {
    let plain = summary_doc_from_plain("概要");
    let (db, project) = setup(Some(&plain));
    replace(&db, vec![span(Some(OLD))]);
    let before = physical(&db);
    for (version, input, form) in [
        (1, plain.as_str(), Some(SummaryForm::Stored)),
        (2, "概要", None),
    ] {
        wire_form(&db, &project, version, Some(input), form, Human, None).unwrap();
        assert_eq!(raw(&db), plain);
        assert_eq!(physical(&db), before);
    }
    let mut doc: Value = serde_json::from_str(&plain).unwrap();
    doc["content"][0]["content"][0]["marks"] =
        json!([{"type":"authorship","attrs":{"source":"human"}}]);
    let stored = normalize_summary_for_storage(&doc.to_string(), &SummaryOrigin::Unmarked, None);
    wire_form(
        &db,
        &project,
        3,
        Some(&stored),
        Some(SummaryForm::Stored),
        Human,
        None,
    )
    .unwrap();
    let marked = raw(&db);
    assert_eq!(summary_plain(&marked), "概要");
    assert_ne!(marked, plain);
    assert!(marked.contains("authorship"));
    assert_eq!(rows(&db), json!([]));
    wire(&db, &project, 4, Some("概要"), Human, None).unwrap();
    assert_eq!(raw(&db), marked);
}

#[test]
fn clear_compares_null_empty_and_document_and_keeps_phase_rows() {
    for current in [None, Some(""), Some(EMPTY), Some(DOCUMENT)] {
        for form in [None, Some(SummaryForm::Stored)] {
            let (db, project) = setup(current);
            replace(&db, vec![span(Some(OLD))]);
            db.with_conn(|conn| {
                conn.execute("INSERT INTO codex_entry_phases (id, entry_id, label) VALUES ('phase', ?1, 'Later')", [ENTRY])?;
                conn.execute("INSERT INTO authorship_spans (id, codex_entry_id, phase_id, from_pos, to_pos, source, model, timestamp)
                     VALUES ('phase-row', ?1, 'phase', 0, 2, 'ai', '__lane_summary__', ?2)", [ENTRY, OLD])?;
                Ok(())
            }).unwrap();
            let before = physical(&db);
            wire_form(&db, &project, 1, Some(""), form, Human, None).unwrap();
            assert_eq!(raw(&db), "");
            assert_eq!(
                physical(&db),
                if current == Some("") {
                    before
                } else {
                    json!([[LANE_SUMMARY_MODEL, "phase-row", OLD]])
                }
            );
        }
    }
}

#[test]
fn mcp_create_records_marked_document_through_core_history() {
    let db = test_db();
    let project = insert_project(&db);
    let mut payload = create(&project, Some("一\n二"));
    payload.surface = Some("mcp".into());
    payload.authorship_spans = serde_json::from_value(json!([span(Some(OLD))])).unwrap();
    let receipt = agent_codex_create_with_tags_impl(&db, payload, None).unwrap();
    assert_eq!(rows(&db), json!([]));
    check_ai(&db, "一\n二", None, None, None);
    let saved = raw(&db);
    replay(&db, &project, &receipt, "undo").unwrap();
    assert_eq!(table_count(&db, "codex_entries"), 0);
    assert_eq!(rows(&db), json!([]));
    replay(&db, &project, &receipt, "redo").unwrap();
    assert_eq!(raw(&db), saved);
    assert_eq!(rows(&db), json!([]));
}

#[test]
fn renderer_create_keeps_real_model_spans_and_marks_the_summary() {
    let db = test_db();
    let project = insert_project(&db);
    let mut payload = create(&project, Some("概要"));
    payload.model = Some("real".into());
    let mut real = span(Some(OLD));
    real["model"] = json!("real");
    payload.authorship_spans = serde_json::from_value(json!([real, span(Some(NEW))])).unwrap();
    renderer_codex_create_impl(&db, payload, renderer_agent_context("create", "created")).unwrap();
    check_ai(&db, "概要", Some("real"), None, None);
    assert_eq!(rows(&db), json!([real]));
}

fn old_entry() -> (Database, String) {
    let (db, project) = setup(Some("元値"));
    grant_agent_codex_authority(&db, &project, ENTRY);
    replace(&db, vec![span(Some(OLD))]);
    (db, project)
}

#[test]
fn renderer_agent_summary_round_trips_via_wire() {
    let (db, project) = old_entry();
    let mut update = patch(&project, 1, "変更\n概要");
    update.model = Some("real".into());
    update.chat_message_id = Some("message".into());
    update.trace_id = Some("main".into());
    update.authorship_spans.as_mut().unwrap()[0].model = update.model.clone();
    let receipt =
        renderer_codex_update_impl(&db, update, renderer_agent_context("write", "updated"))
            .unwrap();
    check_ai(
        &db,
        "変更\n概要",
        Some("real"),
        Some("message"),
        Some("main"),
    );
    assert_eq!(rows(&db), json!([]));
    let saved = raw(&db);
    for (version, origin) in [(2, Undo), (3, Redo), (4, Undo)] {
        wire(&db, &project, version, None, origin, Some(&receipt)).unwrap();
        assert_eq!(raw(&db), if origin == Undo { "元値" } else { &saved });
        assert_eq!(
            rows(&db),
            if origin == Undo {
                json!([span(Some(OLD))])
            } else {
                json!([])
            }
        );
    }
}

fn no_spans_history(mcp: bool) {
    let (db, project) = old_entry();
    let receipt = if mcp {
        let mut update = patch(&project, 1, "");
        update.surface = Some("mcp".into());
        update.authorship_spans = None;
        update.authorship_span_lanes = Some(vec![]);
        agent_codex_update_with_request_impl(&db, update, Some("clear"), None).unwrap()
    } else {
        wire(&db, &project, 1, Some("変更"), Human, None).unwrap()
    };
    let saved = raw(&db);
    assert_eq!(
        saved,
        if mcp {
            String::new()
        } else {
            summary_doc_from_plain("変更")
        }
    );
    assert_eq!(rows(&db), json!([]));
    let journal = db
        .with_conn(|conn| {
            load_undo_journal(conn, &project, receipt["undoJournalId"].as_str().unwrap())
        })
        .unwrap();
    let before: Value = serde_json::from_str(&journal.before_json.unwrap()).unwrap();
    let recorded = &before["authorshipSpans"][0]["timestamp"];
    for (version, origin) in [(2, Undo), (3, Redo), (4, Undo)] {
        if mcp {
            replay(
                &db,
                &project,
                &receipt,
                if origin == Undo { "undo" } else { "redo" },
            )
            .unwrap();
        } else {
            wire(&db, &project, version, None, origin, Some(&receipt)).unwrap();
        }
        assert_eq!(raw(&db), if origin == Undo { "元値" } else { &saved });
        if origin == Undo {
            assert_eq!(
                (recorded, rows(&db)),
                (&json!(OLD), json!([span(Some(OLD))]))
            );
        } else {
            assert_eq!(rows(&db), json!([]));
        }
    }
}

#[test]
fn wire_summary_without_spans_records_the_consumed_time() {
    no_spans_history(false);
}

#[test]
fn mcp_clear_without_spans_records_the_consumed_time() {
    no_spans_history(true);
}

#[test]
fn repeated_summary_with_a_new_request_keeps_the_original_rows() {
    let (db, project) = old_entry();
    let before = physical(&db);
    let mut saved = Vec::new();
    for (version, id) in [(1, "first"), (2, "second")] {
        let mut update = patch(&project, version, "元値");
        update.surface = Some("mcp".into());
        let result = agent_codex_update_with_request_impl(&db, update, Some(id), None).unwrap();
        assert_eq!(result["version"], version + 1);
        assert_eq!(raw(&db), "元値");
        saved.push(physical(&db));
    }
    assert_eq!(saved, [before.clone(), before]);
}

#[test]
fn renderer_equal_summary_replaces_only_body_by_original_lane_index() {
    let (db, project) = old_entry();
    let mut real = span(Some(OLD));
    real["model"] = json!("real");
    replace(
        &db,
        vec![span(Some(OLD)), body_span(), real.clone(), real.clone()],
    );
    let before = physical(&db);
    let mut update = patch(&project, 1, "元値");
    update.content = Some(marked_body("本文"));
    real["timestamp"] = json!(NEW);
    update.authorship_spans = Some(serde_json::from_value(json!([real, real])).unwrap());
    update.authorship_span_lanes = Some(vec![Some("summary".into()), Some("content".into())]);
    renderer_codex_update_impl(&db, update, renderer_agent_context("body", "edited")).unwrap();
    let after = physical(&db);
    assert_eq!(
        &after.as_array().unwrap()[1..],
        &before.as_array().unwrap()[1..]
    );
    assert_eq!(after[0][0], LANE_CONTENT_MODEL);
    assert_eq!(after[0][2], NEW);
    assert_eq!(raw(&db), "元値");
    assert_eq!(
        codex_root_and_spans(&db, ENTRY)["content"],
        marked_body("本文")
    );
}

#[test]
fn changed_summary_and_body_replace_the_base_rows_and_keep_the_body_span() {
    let (db, project) = old_entry();
    let mut real = span(Some(OLD));
    real["model"] = json!("real");
    replace(&db, vec![real, span(Some(OLD)), body_span()]);
    let mut update = patch(&project, 1, "変更");
    update.content = Some(marked_body("本文"));
    let items = json!([span(Some(OLD)), span(Some(NEW))]);
    update.authorship_spans = Some(serde_json::from_value(items).unwrap());
    update.authorship_span_lanes = Some(vec![Some("summary".into()), Some("content".into())]);
    agent_codex_update_impl(&db, update).unwrap();
    let mut expected = body_span();
    expected["timestamp"] = json!(NEW);
    assert_eq!(rows(&db), json!([expected]));
    check_ai(&db, "変更", None, None, None);
}

#[test]
fn merge_distinguishes_absent_empty_and_summary_only_spans() {
    for summary in [None, Some("元値"), Some("")] {
        for body in [false, true] {
            for spans in [None, Some(vec![]), Some(vec![span(Some(NEW))])] {
                let (db, project) = setup(Some("元値"));
                let mut real = span(Some(OLD));
                real["model"] = json!("real");
                replace(&db, vec![span(Some(OLD)), body_span(), real]);
                let mut expected = physical(&db);
                let changed = summary == Some("");
                let replace_body = body && spans.is_some();
                expected
                    .as_array_mut()
                    .unwrap()
                    .retain(|row| match row[0].as_str().unwrap() {
                        LANE_SUMMARY_MODEL => !changed,
                        LANE_CONTENT_MODEL => !replace_body,
                        _ => !(changed && replace_body),
                    });
                let mut update = patch(&project, 1, "");
                update.name = Some("B".into());
                update.summary = summary.map(str::to_owned);
                update.content = body.then(|| EMPTY.into());
                update.authorship_spans = spans.map(|s| serde_json::from_value(json!(s)).unwrap());
                update.authorship_span_lanes = Some(vec![]);
                agent_codex_update_impl(&db, update).unwrap();
                assert_eq!(raw(&db), summary.unwrap_or("元値"));
                assert_eq!(physical(&db), expected);
                assert_eq!(codex_root_and_spans(&db, ENTRY)["name"], "B");
            }
        }
    }
}

#[test]
fn resolved_lanes_validate_all_ranges_and_share_the_recording_rule() {
    for lane in [None, Some(vec![]), Some(vec![Some("other".into())])] {
        let (db, project) = old_entry();
        let mut update = patch(&project, 1, "");
        update.summary = None;
        update.model = Some(LANE_SUMMARY_MODEL.into());
        update.authorship_span_lanes = lane;
        update.authorship_spans.as_mut().unwrap()[0].model = None;
        let mut bad = update.clone();
        bad.authorship_spans.as_mut().unwrap()[0].from_pos = -1;
        let before = state(&db);
        assert!(agent_codex_update_impl(&db, bad)
            .unwrap_err()
            .to_string()
            .contains("fromPos"));
        assert_eq!(state(&db), before);
        let receipt = agent_codex_update_impl(&db, update).unwrap();
        assert_eq!(rows(&db), json!([span(Some(OLD))]));
        let journal = db
            .with_conn(|conn| {
                load_undo_journal(conn, &project, receipt["undoJournalId"].as_str().unwrap())
            })
            .unwrap();
        let saved: Value = serde_json::from_str(&journal.before_json.unwrap()).unwrap();
        assert_eq!(saved["authorshipSpans"][0]["timestamp"], OLD);
    }
}

#[test]
fn renderer_replay_of_raw_edits_preserves_identical_scoped_rows() {
    let (db, project) = setup(Some(DOCUMENT));
    replace(&db, vec![span(Some(OLD))]);
    let receipt = wire(&db, &project, 1, Some("概要"), Human, None).unwrap();
    db.with_conn(|conn| {
        let mut item = span(Some(OLD));
        item["scope"] = json!("base");
        item.as_object_mut().unwrap().remove("timestamp");
        let spans = json!([item]).to_string();
        assert_eq!(
            conn.execute(
                "UPDATE undo_journal SET
            before_json=json_set(before_json,'$.summary',?1,'$.authorshipSpans',json(?2)),
            after_json=json_set(after_json,'$.summary','概要','$.authorshipSpans',json(?2))
            WHERE id=?3 AND base_version=1 AND result_version=2",
                [DOCUMENT, &spans, receipt["undoJournalId"].as_str().unwrap()]
            )?,
            1
        );
        conn.execute(
            "UPDATE codex_entries SET summary='概要' WHERE id=?1",
            [ENTRY],
        )?;
        Ok(())
    })
    .unwrap();
    let original = physical(&db);
    assert_eq!(rows(&db), json!([span(Some(OLD))]));
    for (version, origin, expected) in [(2, Undo, DOCUMENT), (3, Redo, "概要")] {
        wire(&db, &project, version, None, origin, Some(&receipt)).unwrap();
        assert_eq!(raw(&db), expected);
        assert_eq!(physical(&db), original);
    }
}

#[test]
fn wire_request_hash_distinguishes_inputs_stored_as_empty() {
    for (first, second) in [
        (None, Some(SummaryForm::Stored)),
        (Some(SummaryForm::Stored), None),
    ] {
        let db = test_db();
        let project = insert_project(&db);
        let context = codex_history_renderer_context(&db, Human, None);
        wire_create(&db, &project, Some(""), first, context.clone()).unwrap();
        assert_eq!(raw(&db), "");
        let error = wire_create(&db, &project, Some(""), second, context).unwrap_err();
        assert!(error
            .to_string()
            .contains("AGENT_CODEX_CREATE_IDEMPOTENCY_CONFLICT"));
    }
}

#[test]
fn agent_retry_reads_an_existing_plain_summary_receipt() {
    let (db, project) = setup(Some("旧式"));
    let payload = patch(&project, 1, "旧式");
    let mut legacy = payload.clone();
    legacy.session_id.clear();
    let hash = idempotency_hash("agent_codex_update", &legacy).unwrap();
    let expected =
        json!({"version":2,"entityId":ENTRY,"changeEventUid":"event","undoJournalId":"journal"});
    db.with_conn(|conn| {
        conn.execute("UPDATE codex_entries SET version=2 WHERE id=?1", [ENTRY])?;
        conn.execute("INSERT INTO idempotency_requests (domain,request_id,project_id,payload_hash,tombstone_json)
            VALUES ('agent_codex_update','sent',?1,?2,?3)", [&project, &hash, &expected.to_string()])?;
        Ok(())
    }).unwrap();
    let before = state(&db);
    let result = agent_codex_update_with_request_impl(&db, payload, Some("sent"), None).unwrap();
    assert_eq!(result, expected);
    assert_eq!(state(&db), before);
}
