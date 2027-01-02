use super::*;
use grimodex_core::summary_document::summary_doc_from_plain as doc;
use NarrativeChangeOrigin::{AiApply, Human, Import, Migration, Redo, Restore, Undo};

const PROJECT: &str = "project";
const ENTRY: &str = "entry";
const EMPTY_DOC: &str = r#"{"type":"doc"}"#;
const MARKED: &str = r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"人の印","marks":[{"type":"authorship","attrs":{"source":"human"}}]}]}]}"#;

const T: &str =
    r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"文A"}]}]}"#;
const BROKEN: &str = r#"{"type":"doc","content":[{"type":"text","text":"\ud800"}]}"#;
const SPACED: &str = r#"{"type": "doc", "content": [{"type": "paragraph", "content": [{"type": "text", "text": "文A"}]}]}"#;

fn setup() -> Database {
    database_for(PROJECT)
}

fn database_for(project: &str) -> Database {
    let db = test_db();
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO projects (id, title) VALUES (?1, 'Test')",
            [project],
        )?;
        crate::narrative_extraction::ensure_scope_registry_in_tx(conn, project, "fixture")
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
        Restore => ("restore-or-migration", "restore-controller"),
        Migration => ("restore-or-migration", "migration-runner"),
        _ => unreachable!(),
    };
    ctx.origin = origin;
    (ctx.authority_route, ctx.caller, ctx.controls) = renderer_authority_fields(route, caller);
    ctx
}

fn payload(version: i64, text: &str, stored_form: bool) -> Value {
    let input = if version == 0 {
        create(text)
    } else {
        update(version, text)
    };
    if stored_form {
        stored(input)
    } else {
        input
    }
}

fn create(summary: &str) -> Value {
    json!({"projectId":PROJECT, "sessionId":"sess", "entryId":ENTRY, "surface":"manual",
        "typeSlug":"character", "name":"A", "summary":summary, "authorshipSpans":[]})
}

fn update(version: i64, summary: &str) -> Value {
    json!({"projectId":PROJECT, "sessionId":"sess", "entryId":ENTRY, "surface":"manual",
        "baseVersion":version, "summary":summary})
}

fn stored(mut input: Value) -> Value {
    input["summaryForm"] = json!("stored");
    input
}

fn write(
    db: &Database,
    mut input: Value,
    context: RendererCanonicalWriteContext,
) -> anyhow::Result<Value> {
    if input.get("baseVersion").is_some() {
        renderer_codex_update_wire_impl(db, serde_json::from_value(input)?, context)
    } else {
        input["requestId"] = json!(context.request_id);
        renderer_codex_create_wire_impl(db, serde_json::from_value(input)?, context)
    }
}

fn forward(db: &Database, input: Value, origin: NarrativeChangeOrigin) -> anyhow::Result<Value> {
    let ctx = context(db, origin);
    validate_renderer_authority_context(&ctx).unwrap();
    write(db, input, ctx)
}

fn raw(db: &Database) -> String {
    codex_root_and_spans(db, ENTRY)["summary"]
        .as_str()
        .unwrap()
        .to_owned()
}

fn fingerprints(project: &str, entry: &str, values: [&str; 2], stored_form: bool) -> [String; 2] {
    let db = database_for(project);
    [create(values[0]), update(1, values[1])].map(|mut input| {
        input["projectId"] = json!(project);
        input["entryId"] = json!(entry);
        let ctx = codex_history_renderer_context(&db, Human, None);
        let id = ctx.request_id.clone();
        write(&db, if stored_form { stored(input) } else { input }, ctx).unwrap();
        db.with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT payload_hash FROM idempotency_requests WHERE request_id = ?1",
                [id],
                |row| row.get(0),
            )?)
        })
        .unwrap()
    })
}

#[test]
fn request_hashes_distinguish_stored_and_default_input() {
    let hashes = |form| fingerprints("summary-project", "summary-entry", ["概要", "変更"], form);
    let plain = hashes(false);
    assert_eq!(
        plain,
        [
            "4cf322a74915b054b4432ad743ec7cb3f2f03f97e650ea4fae4bed26aea5daa9",
            "4ffdde88554cee369b6aa34af984081e3f57192dca0325295e3c73460cbe4ff7",
        ]
    );
    let specified = hashes(true);
    assert!(
        specified[0] != plain[0] && specified[1] != plain[1],
        "{specified:?}"
    );
}

fn agent_write(db: &Database, mut input: Value) {
    input["surface"] = json!("in-app-agent");
    if input.get("baseVersion").is_some() {
        renderer_codex_update_impl(
            db,
            serde_json::from_value(input).unwrap(),
            renderer_agent_context("update", "updated"),
        )
        .unwrap();
    } else {
        input["requestId"] = json!("create");
        renderer_codex_create_impl(
            db,
            serde_json::from_value(input).unwrap(),
            renderer_agent_context("create", "created"),
        )
        .unwrap();
    }
}

fn check_mark(value: &str, text: &str, source: &str) {
    let data: Value = serde_json::from_str(value).unwrap();
    assert_eq!(summary_plain(value), text);
    let paragraphs = data["content"].as_array().unwrap();
    assert_eq!(paragraphs.len(), text.split('\n').count());
    for (paragraph, line) in paragraphs.iter().zip(text.split('\n')) {
        let node = &paragraph["content"][0];
        assert_eq!(node["text"], line);
        assert_eq!(node["marks"].as_array().unwrap().len(), 1);
        assert_eq!(node["marks"][0]["type"], "authorship");
        let attrs = &node["marks"][0]["attrs"];
        assert_eq!(attrs["source"], source);
        assert_eq!(attrs.as_object().unwrap().len(), 9);
    }
}

#[test]
fn agent_treats_document_strings_as_marked_text_with_or_without_form() {
    for (first, second) in [(EMPTY_DOC, MARKED), (MARKED, EMPTY_DOC)] {
        for input in [stored, std::convert::identity] {
            let db = setup();
            agent_write(&db, input(create(first)));
            check_mark(&raw(&db), first, "ai");
            agent_write(&db, input(update(1, second)));
            check_mark(&raw(&db), second, "ai");
        }
    }
}

fn ai_doc(text: &str) -> String {
    let db = setup();
    agent_write(&db, create(text));
    let value = raw(&db);
    check_mark(&value, text, "ai");
    value
}

fn ai(db: &Database, version: i64, text: &str, stored: bool) -> String {
    let mut input = payload(version, text, stored);
    input.as_object_mut().unwrap().remove("surface");
    if version == 0 {
        input["requestId"] = json!("create");
        agent_codex_create_impl(db, serde_json::from_value(input).unwrap()).unwrap();
    } else {
        agent_codex_update_impl(db, serde_json::from_value(input).unwrap()).unwrap();
    }
    let value = raw(db);
    check_mark(&value, text, "ai");
    value
}

fn with_summary(current: Option<&str>) -> Database {
    let db = setup();
    db.with_conn(|conn| {
        conn.execute(
            "INSERT INTO codex_entries (id, project_id, type, name, summary, version)
             VALUES (?1, ?2, 'character', 'A', ?3, 1)",
            rusqlite::params![ENTRY, PROJECT, current],
        )?;
        Ok(())
    })
    .unwrap();
    db
}

#[test]
fn text_and_stored_input_matrix() {
    let typed = doc("打文");
    let t = doc("文A");
    let d = doc("文D");
    let surrounded = format!("前{t}後");
    let columns = [
        ("T打", typed.as_str(), doc(&typed)),
        ("前T文後", &surrounded, doc(&surrounded)),
        ("空", "", String::new()),
        ("文A", "文A", doc("文A")),
        ("T文", &t, doc(&t)),
        ("1字→戻す", &t, doc(&t)),
        ("D", &d, d.clone()),
        ("T空", EMPTY_DOC, doc(EMPTY_DOC)),
    ];
    let rows = [
        ("空", String::new()),
        ("裸P", "文A".into()),
        ("doc(P)", t.clone()),
        ("doc[AI](P)", ai_doc("文A")),
        ("裸T空", EMPTY_DOC.into()),
        ("裸T文", SPACED.into()),
        ("doc(T文)", doc(&t)),
        ("doc[AI](T文)", ai_doc(&t)),
        ("doc(J)", doc(&d)),
        ("doc[AI](J)", ai_doc(&d)),
    ];
    let mut mismatches = vec![];
    for (row, current) in rows {
        for (column, text, default) in &columns {
            let db = with_summary(Some(&current));
            let mut version = 1;
            if *column == "1字→戻す" {
                let extra = format!("{t}字");
                forward(&db, update(version, &extra), Human).unwrap();
                version += 1;
                assert_eq!(raw(&db), doc(&extra));
            }
            let mut input = update(version, text);
            if *column == "D" {
                input = stored(input);
            }
            forward(&db, input, Human).unwrap();
            let expected = match (*column, row) {
                ("文A", "裸P" | "doc(P)" | "doc[AI](P)" | "裸T文")
                | ("T文", "doc(T文)" | "doc[AI](T文)")
                | ("1字→戻す", "doc(T文)") => &current,
                _ => default,
            };
            let actual = raw(&db);
            let plain = if *column == "D" { "文D" } else { text };
            if &actual != expected || summary_plain(&actual) != plain {
                mismatches.push((row, *column));
            }
        }
    }
    assert!(
        mismatches.is_empty(),
        "{}/80: {mismatches:?}",
        mismatches.len()
    );
}

#[test]
fn null_and_empty_start_with_the_same_text_result() {
    let db = with_summary(None);
    forward(&db, update(1, "文A"), Human).unwrap();
    assert_eq!(raw(&db), doc("文A"));
}

#[test]
fn default_create_treats_empty_document_as_text() {
    let db = setup();
    forward(&db, create(EMPTY_DOC), Human).unwrap();
    assert_eq!(raw(&db), doc(EMPTY_DOC));
}

#[test]
fn default_create_and_update_keep_mark_syntax_as_text() {
    let db = setup();
    forward(&db, create(MARKED), Human).unwrap();
    let created = raw(&db);
    forward(&db, update(1, EMPTY_DOC), Human).unwrap();
    assert_eq!(raw(&db), doc(EMPTY_DOC));
    forward(&db, update(2, MARKED), Human).unwrap();
    assert_eq!([created, raw(&db)], [doc(MARKED), doc(MARKED)]);
}

#[test]
fn stored_accepts_canonical_documents_and_legacy_text() {
    let db = setup();
    let d = doc("文D");
    forward(&db, stored(create(&d)), Human).unwrap();
    assert_eq!(raw(&db), d);
    forward(&db, stored(update(1, "旧い平文")), Human).unwrap();
    assert_eq!(raw(&db), doc("旧い平文"));
    forward(&db, stored(update(2, &d)), Human).unwrap();
    assert_eq!(raw(&db), d);
    forward(&db, stored(update(3, "")), Human).unwrap();
    assert_eq!(raw(&db), "");
}

#[test]
fn null_summary_accepts_literal_text() {
    let db = with_summary(None);
    write(&db, payload(1, EMPTY_DOC, false), context(&db, Human)).unwrap();
    assert_eq!(raw(&db), doc(EMPTY_DOC));
}

#[test]
fn agent_create_and_update_mark_literal_text() {
    for stored in [false, true] {
        for (first, second) in [(EMPTY_DOC, MARKED), (MARKED, EMPTY_DOC)] {
            let db = setup();
            ai(&db, 0, first, stored);
            ai(&db, 1, second, stored);
        }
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
fn stored_update_requires_canonical_bytes_before_any_write() {
    let db = setup();
    write(&db, payload(0, "元", false), context(&db, Human)).unwrap();
    for text in [EMPTY_DOC, SPACED, MARKED] {
        refused(&db, payload(1, text, true), context(&db, Human));
    }
}

#[test]
fn human_create_normalizes_empty_document() {
    let db = setup();
    write(
        &db,
        payload(0, r#"{"type": "doc"}"#, true),
        context(&db, Human),
    )
    .unwrap();
    assert_eq!(raw(&db), "");
}

#[test]
fn human_crlf_edit_keeps_ai_summary() {
    let db = setup();
    let original = ai(&db, 0, "甲\n乙", false);
    write(&db, payload(1, "甲\r\n乙", false), context(&db, Human)).unwrap();
    assert_eq!(raw(&db), original);
}

#[test]
fn direct_create_normalizes_readable_document() {
    for origin in [Human, Migration] {
        let db = setup();
        write(&db, payload(0, SPACED, true), context(&db, origin)).unwrap();
        assert_eq!(raw(&db), T);
    }
}

/// ゴミ箱からの復元は、保存値の指定付きの作成（Human）で送る。非正規の文書も master と同じく通る。
#[test]
fn restore_create_accepts_noncanonical_document_and_refuses_unreadable() {
    let db = setup();
    write(&db, payload(0, SPACED, true), context(&db, Human)).unwrap();
    assert_eq!(raw(&db), T);
    let db = setup();
    refused(&db, payload(0, BROKEN, true), context(&db, Human));
}

#[test]
fn stored_requires_summary_on_create_and_update() {
    let db = setup();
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
fn wire_accepts_only_the_stored_string() {
    for value in [
        json!("text"),
        json!(""),
        json!(0),
        json!(1),
        json!(false),
        Value::Null,
        json!({"stored":null}),
    ] {
        let mut input = create("文");
        input["summaryForm"] = value.clone();
        assert!(
            serde_json::from_value::<RendererCodexCreateWire>(input).is_err(),
            "{value}"
        );
        let mut input = update(1, "文");
        input["summaryForm"] = value.clone();
        assert!(
            serde_json::from_value::<RendererCodexUpdateWire>(input).is_err(),
            "{value}"
        );
    }
}

#[test]
fn replay_uses_journal_without_stored_form() {
    for origin in [Undo, Redo] {
        let db = setup();
        let created = forward(&db, create("元"), Human).unwrap();
        let deleted = if origin == Undo {
            codex_history_renderer_delete(&db, PROJECT, ENTRY, 1, Human, None).unwrap()
        } else {
            codex_history_renderer_delete(&db, PROJECT, ENTRY, 1, Undo, Some(&created)).unwrap();
            created
        };
        let context = codex_history_renderer_context(&db, origin, Some(&deleted));
        assert!(write(&db, stored(create("表示")), context.clone()).is_err());
        write(&db, create("表示"), context).unwrap();
        assert_eq!(raw(&db), doc("元"));
    }
    let db = setup();
    forward(&db, create("元"), Human).unwrap();
    let receipt = forward(&db, update(1, "新"), Human).unwrap();
    for (version, origin) in [(2, Undo), (3, Redo)] {
        let context = codex_history_renderer_context(&db, origin, Some(&receipt));
        let input = update(version, "表示");
        assert!(write(&db, stored(input.clone()), context.clone()).is_err());
        write(&db, input, context).unwrap();
        assert_eq!(raw(&db), doc(if origin == Undo { "元" } else { "新" }));
    }
}

#[test]
fn import_create_normalizes_mark_attributes() {
    let db = setup();
    forward(&db, stored(create(MARKED)), Import).unwrap();
    let value = raw(&db);
    assert_eq!(
        value,
        normalize_summary_for_storage(MARKED, &SummaryOrigin::Unmarked, None)
    );
    check_mark(&value, "人の印", "human");
}

#[test]
fn scan_create_accepts_only_default_input() {
    let db = setup();
    db.with_conn(|conn| {
        conn.execute("INSERT INTO project_settings (project_id,key,value) VALUES (?1,'scan.import.state','staging')", [PROJECT])?;
        Ok(())
    }).unwrap();
    let mut input = create(&doc("文D"));
    input["requireScanStaging"] = json!(true);
    assert!(forward(&db, stored(input.clone()), Import).is_err());
    input["summary"] = json!(SPACED);
    refused(&db, stored(input.clone()), context(&db, Import));
    input["summary"] = json!(MARKED);
    assert!(forward(&db, stored(input.clone()), Import).is_err());
    forward(&db, input, Import).unwrap();
    assert_eq!(raw(&db), doc(MARKED));
}

#[test]
fn import_update_requires_canonical_documents() {
    let db = setup();
    forward(&db, create("元"), Human).unwrap();
    refused(&db, stored(update(1, MARKED)), context(&db, Import));
    assert_eq!(raw(&db), doc("元"));
}

#[test]
fn manual_and_restore_create_require_canonical_documents() {
    for origin in [Human, Restore] {
        for text in [EMPTY_DOC, MARKED, &format!(" {}", doc("文A"))] {
            let db = setup();
            forward(&db, stored(create(text)), origin).unwrap();
            let canonical = normalize_summary_for_storage(text, &SummaryOrigin::Unmarked, None);
            assert_eq!(raw(&db), canonical);
            assert!(is_valid_stored_summary(&raw(&db)));
        }
        for text in [BROKEN, r#"{"type":"doc","content":[1e309]}"#] {
            let db = setup();
            refused(&db, stored(create(text)), context(&db, origin));
        }
    }
}

#[test]
fn replay_uses_journal_without_form() {
    let db = setup();
    let receipt = write(&db, payload(0, "元", false), context(&db, Human)).unwrap();
    for origin in [Undo, Redo] {
        for version in [0, 1] {
            let ctx = codex_history_renderer_context(&db, origin, Some(&receipt));
            refused(&db, payload(version, T, true), ctx);
        }
    }
}

#[test]
fn request_hash_preserves_default_and_distinguishes_stored() {
    let hashes = |form| fingerprints(PROJECT, ENTRY, ["", ""], form);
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
fn duplicate_and_import_keep_marked_documents_byte_for_byte() {
    let source = ai_doc("印");
    for origin in [Human, Import] {
        let db = setup();
        forward(&db, stored(create(&source)), origin).unwrap();
        assert_eq!(raw(&db), source);
        check_mark(&raw(&db), "印", "ai");
    }
}

#[test]
fn interactive_agent_route_accepts_only_default_input() {
    let db = setup();
    let d = doc("文D");
    let input = stored(create(&d));
    refused(&db, input.clone(), context(&db, AiApply));
    forward(&db, input, Human).unwrap();
    let input = stored(update(1, &d));
    refused(&db, input.clone(), context(&db, AiApply));
    forward(&db, input, Human).unwrap();
    assert_eq!(raw(&db), d);
    let db = setup();
    forward(&db, create("元"), AiApply).unwrap();
    forward(&db, update(1, "新"), AiApply).unwrap();
}

#[test]
fn scan_create_accepts_a_document_only_when_the_ai_wrote_all_of_it() {
    let staging = || {
        let db = setup();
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
    check_mark(&raw(&db), "説明", "ai");

    for refused_value in [
        summary(&[text("説明", Some("ai")), text("作者", None)]),
        summary(&[text("説明", Some("ai")), text("作者", Some("human"))]),
        json!({"type":"doc","content":[{"type":"paragraph","content":[{
            "type":"text","text":"説明","marks":[
                {"type":"authorship","attrs":{"source":"ai"}},
                {"type":"authorship","attrs":{"source":"human"}}]}]}]})
        .to_string(),
        EMPTY_DOC.to_owned(),
    ] {
        let db = staging();
        refused(&db, input(&refused_value), context(&db, Import));
    }
}
