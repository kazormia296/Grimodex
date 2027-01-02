use super::*;
use grimodex_core::summary_document::summary_doc_from_plain as doc;
use NarrativeChangeOrigin::{AiApply, Human, Import, Migration, Redo, Undo};

const EMPTY: &str = r#"{"type":"doc"}"#;
const HUMAN: &str = r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"人の印","marks":[{"type":"authorship","attrs":{"source":"human"}}]}]}]}"#;
const T: &str =
    r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"文A"}]}]}"#;
const BROKEN: &str = r#"{"type":"doc","content":[{"type":"text","text":"\ud800"}]}"#;
const SPACED: &str = r#"{"type": "doc", "content": [{"type": "paragraph", "content": [{"type": "text", "text": "文A"}]}]}"#;

fn database() -> Database {
    let db = test_db();
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO projects (id,title) VALUES ('project','Test')",
            [],
        )?;
        crate::narrative_extraction::ensure_scope_registry_in_tx(conn, "project", "fixture")
    })
    .unwrap();
    db
}

fn context(db: &Database, origin: NarrativeChangeOrigin) -> RendererCanonicalWriteContext {
    let mut ctx = codex_history_renderer_context(db, Human, None);
    let (route, caller) = match origin {
        Human => return ctx,
        AiApply => return renderer_agent_context(&ctx.request_id, &ctx.event_uid),
        Import => ("import-apply", "import-session"),
        Migration => ("restore-or-migration", "migration-runner"),
        _ => unreachable!(),
    };
    ctx.origin = origin;
    (ctx.authority_route, ctx.caller, ctx.controls) = renderer_authority_fields(route, caller);
    ctx
}

fn payload(version: i64, text: &str, stored: bool) -> Value {
    let mut input = json!({"projectId":"project","sessionId":"sess","entryId":"entry",
        "surface":"manual","summary":text});
    if version == 0 {
        input["requestId"] = json!("create");
        input["typeSlug"] = json!("character");
        input["name"] = json!("A");
        input["authorshipSpans"] = json!([]);
    } else {
        input["baseVersion"] = json!(version);
    }
    if stored {
        input["summaryForm"] = json!("stored");
    }
    input
}

fn write(db: &Database, input: Value, ctx: RendererCanonicalWriteContext) -> anyhow::Result<Value> {
    if input.get("baseVersion").is_some() {
        renderer_codex_update_wire_impl(db, serde_json::from_value(input)?, ctx)
    } else {
        renderer_codex_create_wire_impl(db, serde_json::from_value(input)?, ctx)
    }
}

fn raw(db: &Database) -> String {
    db.with_conn(|conn| {
        Ok(conn.query_row(
            "SELECT summary FROM codex_entries WHERE id='entry'",
            [],
            |r| r.get(0),
        )?)
    })
    .unwrap()
}

fn ai(db: &Database, version: i64, text: &str, stored: bool) -> String {
    let mut input = payload(version, text, stored);
    input.as_object_mut().unwrap().remove("surface");
    if version == 0 {
        agent_codex_create_impl(db, serde_json::from_value(input).unwrap()).unwrap();
    } else {
        agent_codex_update_impl(db, serde_json::from_value(input).unwrap()).unwrap();
    }
    let value = raw(db);
    assert_eq!(summary_plain(&value), text);
    assert_mark(&value, "ai");
    value
}

fn assert_mark(value: &str, source: &str) {
    let value: Value = serde_json::from_str(value).unwrap();
    let marks = value["content"][0]["content"][0]["marks"]
        .as_array()
        .unwrap();
    assert_eq!(marks.len(), 1);
    assert_eq!(marks[0]["type"], "authorship");
    assert_eq!(marks[0]["attrs"]["source"], source);
    assert_eq!(marks[0]["attrs"].as_object().unwrap().len(), 9);
}

#[test]
fn summary_input_matrix() {
    let typed = T.replace("文A", "打文");
    let surrounding = format!("前{T}後");
    let d = doc("文D");
    let marked = |text: &str| ai(&database(), 0, text, false);
    // 行ごとに「文A」と T の列だけが現在値を保持し得る。
    let rows = [
        ("空", String::new(), false, false),
        ("裸P", "文A".into(), true, false),
        ("doc(P)", doc("文A"), true, false),
        ("doc[AI](P)", marked("文A"), true, false),
        ("裸T空", EMPTY.into(), false, false),
        ("裸T文", SPACED.into(), true, false),
        ("doc(T文)", doc(T), false, true),
        ("doc[AI](T文)", marked(T), false, true),
        ("doc(J)", doc(&d), false, false),
        ("doc[AI](J)", marked(&d), false, false),
    ];
    let mut failures = Vec::new();
    for (row, current, keep_p, keep_t) in rows {
        for (column, input, expected) in [
            ("T打", typed.as_str(), doc(&typed)),
            ("前T文後", &surrounding, doc(&surrounding)),
            ("空", "", String::new()),
            (
                "文A",
                "文A",
                if keep_p { current.clone() } else { doc("文A") },
            ),
            ("T文", T, if keep_t { current.clone() } else { doc(T) }),
            ("1字→戻す", T, doc(T)),
            ("D", &d, d.clone()),
            ("T空", EMPTY, doc(EMPTY)),
        ] {
            // 各欄で同じ項目と変更履歴の起点を作り直す。
            let db = with_summary(Some(&current));
            let mut version = 1;
            if column == "1字→戻す" {
                write(
                    &db,
                    payload(version, &format!("{T}字"), false),
                    context(&db, Human),
                )
                .unwrap();
                version += 1;
                assert_eq!(raw(&db), doc(&format!("{T}字")));
            }
            write(
                &db,
                payload(version, input, column == "D"),
                context(&db, Human),
            )
            .unwrap();
            if raw(&db) != expected {
                failures.push((row, column));
            }
        }
    }
    assert_eq!(failures.len(), 0, "{failures:?}");
}

fn with_summary(summary: Option<&str>) -> Database {
    let db = database();
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO codex_entries (id, project_id, type, name, summary, version)
             VALUES ('entry','project','character','A',?1,1)",
            [summary],
        )?;
        Ok(())
    })
    .unwrap();
    db
}

#[test]
fn null_summary_accepts_literal_text() {
    let db = with_summary(None);
    write(&db, payload(1, EMPTY, false), context(&db, Human)).unwrap();
    assert_eq!(raw(&db), doc(EMPTY));
}

#[test]
fn human_create_and_update_store_literal_text() {
    let db = database();
    write(&db, payload(0, HUMAN, false), context(&db, Human)).unwrap();
    let created = raw(&db);
    write(&db, payload(1, EMPTY, false), context(&db, Human)).unwrap();
    let changed = raw(&db);
    write(&db, payload(2, HUMAN, false), context(&db, Human)).unwrap();
    assert_eq!(
        [created, changed, raw(&db)],
        [doc(HUMAN), doc(EMPTY), doc(HUMAN)]
    );
}

#[test]
fn agent_create_and_update_mark_literal_text() {
    for stored in [false, true] {
        for (first, second) in [(EMPTY, HUMAN), (HUMAN, EMPTY)] {
            let db = database();
            ai(&db, 0, first, stored);
            ai(&db, 1, second, stored);
        }
    }
}

#[test]
fn stored_document_and_legacy_text() {
    let db = database();
    let d = doc("文D");
    for (version, text, expected) in [
        (0, d.as_str(), d.clone()),
        (1, "旧", doc("旧")),
        (2, "", String::new()),
    ] {
        write(&db, payload(version, text, true), context(&db, Human)).unwrap();
        assert_eq!(raw(&db), expected);
    }
}

fn snapshot(db: &Database) -> Value {
    let row = (table_count(db, "codex_entries") != 0).then(|| codex_root_and_spans(db, "entry"));
    json!([
        row,
        table_count(db, "undo_journal"),
        table_count(db, "change_events"),
        table_count(db, "narrative_change_transactions"),
        table_count(db, "narrative_change_events"),
        table_count(db, "idempotency_requests")
    ])
}

fn refused(db: &Database, input: Value, ctx: RendererCanonicalWriteContext) {
    let before = snapshot(db);
    let error = write(db, input, ctx).unwrap_err();
    assert!(error.to_string().contains("summaryForm"), "{error}");
    assert_eq!(snapshot(db), before);
}

#[test]
fn human_update_requires_canonical_document() {
    let db = database();
    write(&db, payload(0, "元", false), context(&db, Human)).unwrap();
    for text in [EMPTY, SPACED, HUMAN] {
        refused(&db, payload(1, text, true), context(&db, Human));
    }
}

#[test]
fn human_create_normalizes_empty_document() {
    let db = database();
    write(&db, payload(0, r#"{"type": "doc"}"#, true), context(&db, Human)).unwrap();
    assert_eq!(raw(&db), "");
}

#[test]
fn human_crlf_edit_keeps_ai_summary() {
    let db = database();
    let original = ai(&db, 0, "甲\n乙", false);
    write(&db, payload(1, "甲\r\n乙", false), context(&db, Human)).unwrap();
    assert_eq!(raw(&db), original);
}

#[test]
fn direct_create_normalizes_readable_document() {
    for origin in [Human, Migration] {
        let db = database();
        write(&db, payload(0, SPACED, true), context(&db, origin)).unwrap();
        assert_eq!(raw(&db), T);
    }
}

/// ゴミ箱からの復元は、保存値の指定付きの作成（Human）で送る。非正規の文書も master と同じく通る。
#[test]
fn restore_create_accepts_noncanonical_document_and_refuses_unreadable() {
    let db = database();
    write(&db, payload(0, SPACED, true), context(&db, Human)).unwrap();
    assert_eq!(raw(&db), T);
    let db = database();
    refused(&db, payload(0, BROKEN, true), context(&db, Human));
}

#[test]
fn import_update_requires_canonical_document() {
    let db = database();
    write(&db, payload(0, "元", false), context(&db, Human)).unwrap();
    refused(&db, payload(1, HUMAN, true), context(&db, Import));
}

#[test]
fn import_create_normalizes_authorship() {
    let db = database();
    write(&db, payload(0, HUMAN, true), context(&db, Import)).unwrap();
    assert_eq!(
        raw(&db),
        normalize_summary_for_storage(HUMAN, &SummaryOrigin::Unmarked, None)
    );
    assert_mark(&raw(&db), "human");
}

#[test]
fn duplicate_and_import_keep_stored_marks() {
    let original = ai(&database(), 0, "印", false);
    for origin in [Human, Import] {
        let db = database();
        write(&db, payload(0, &original, true), context(&db, origin)).unwrap();
        assert_eq!(raw(&db), original);
        assert_mark(&raw(&db), "ai");
    }
}

#[test]
fn scan_create_takes_only_text() {
    let db = database();
    db.with_conn(|conn| {
        conn.execute("INSERT INTO project_settings (project_id,key,value) VALUES ('project','scan.import.state','staging')", [])?;
        Ok(())
    }).unwrap();
    for text in [T, SPACED] {
        let mut input = payload(0, text, true);
        input["requireScanStaging"] = json!(true);
        refused(&db, input, context(&db, Import));
    }
}

#[test]
fn interactive_renderer_route_takes_only_text() {
    let db = database();
    for version in [0, 1] {
        let input = payload(version, &doc("文D"), true);
        refused(&db, input.clone(), context(&db, AiApply));
        write(&db, input, context(&db, Human)).unwrap();
    }
}

#[test]
fn stored_requires_summary() {
    let db = database();
    for version in [0, 1] {
        let mut input = payload(version, "", true);
        input.as_object_mut().unwrap().remove("summary");
        refused(&db, input.clone(), context(&db, Human));
        input["summary"] = Value::Null;
        refused(&db, input, context(&db, Human));
        write(&db, payload(version, "元", false), context(&db, Human)).unwrap();
    }
}

#[test]
fn wire_accepts_only_stored() {
    for form in [
        json!("text"),
        json!(""),
        json!(0),
        json!(false),
        Value::Null,
        json!({"stored":null}),
    ] {
        let mut create = payload(0, T, false);
        let mut update = payload(1, T, false);
        create["summaryForm"] = form.clone();
        update["summaryForm"] = form;
        assert!(serde_json::from_value::<RendererCodexCreateWire>(create).is_err());
        assert!(serde_json::from_value::<RendererCodexUpdateWire>(update).is_err());
    }
}

#[test]
fn replay_uses_journal_without_form() {
    let db = database();
    let receipt = write(&db, payload(0, "元", false), context(&db, Human)).unwrap();
    for origin in [Undo, Redo] {
        for version in [0, 1] {
            let ctx = codex_history_renderer_context(&db, origin, Some(&receipt));
            refused(&db, payload(version, T, true), ctx);
        }
    }
}

fn hashes(stored: bool) -> Vec<String> {
    let db = database();
    (0..=1)
        .map(|version| {
            let ctx = context(&db, Human);
            let request_id = ctx.request_id.clone();
            write(&db, payload(version, "", stored), ctx).unwrap();
            db.with_conn(|conn| {
                Ok(conn.query_row(
                    "SELECT payload_hash FROM idempotency_requests WHERE request_id=?1",
                    [&request_id],
                    |r| r.get(0),
                )?)
            })
            .unwrap()
        })
        .collect()
}

#[test]
fn request_hash_preserves_default_and_distinguishes_stored() {
    let default = hashes(false);
    assert_eq!(
        default,
        [
            "dab231cb3ec46b988d07e2c056a6f38fd1fc399344e800545cabac3479e623b6",
            "c98d2e5ee2f3c4d7a5c75c3cfedefe3c1d434abf195c5bc83363d31fe1e7656b",
        ]
    );
    for (old, stored) in default.iter().zip(hashes(true)) {
        assert_ne!(old, &stored);
    }
}

#[test]
fn scan_create_accepts_a_document_only_when_the_ai_wrote_all_of_it() {
    let staging = || {
        let db = database();
        db.with_conn(|conn| {
            conn.execute("INSERT INTO project_settings (project_id,key,value) VALUES ('project','scan.import.state','staging')", [])?;
            Ok(())
        })
        .unwrap();
        db
    };
    let text = |text: &str, source: Option<&str>| match source {
        Some(source) => json!({"type":"text","text":text,
            "marks":[{"type":"authorship","attrs":{"source":source}}]}),
        None => json!({"type":"text","text":text}),
    };
    let summary = |texts: &[Value]| {
        json!({"type":"doc","content":[{"type":"paragraph","content":texts}]}).to_string()
    };
    let input = |value: &str| {
        let mut input = payload(0, value, true);
        input["requireScanStaging"] = json!(true);
        input
    };

    let db = staging();
    let ai = summary(&[text("説明", Some("ai"))]);
    write(&db, input(&ai), context(&db, Import)).unwrap();
    assert_mark(&raw(&db), "ai");

    for refused_value in [
        summary(&[text("説明", Some("ai")), text("作者", None)]),
        summary(&[text("説明", Some("ai")), text("作者", Some("human"))]),
        json!({"type":"doc","content":[{"type":"paragraph","content":[{
            "type":"text","text":"説明","marks":[
                {"type":"authorship","attrs":{"source":"ai"}},
                {"type":"authorship","attrs":{"source":"human"}}]}]}]})
        .to_string(),
        EMPTY.to_owned(),
    ] {
        let db = staging();
        refused(&db, input(&refused_value), context(&db, Import));
    }
}
