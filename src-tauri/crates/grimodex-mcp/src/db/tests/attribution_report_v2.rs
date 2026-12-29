use super::*;
use crate::db::attribution_v2::attribution_report_v2;
use serde_json::{json, Value};

const NOTE: &str = "Counts come from authorship marks in the saved text, in UTF-16 code units. v1 summed stored span ranges, so figures can differ. Unreadable values are excluded from the totals and counted in uncountedRows.";

fn doc(text: &str, source: &str, model: Option<&str>) -> String {
    let mut attrs = json!({"source": source});
    if let Some(model) = model {
        attrs["model"] = json!(model);
    }
    json!({"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":text,"marks":[{"type":"authorship","attrs":attrs}]}]}]}).to_string()
}

fn report(conn: &Connection, project: &str, scene: Option<&str>) -> Value {
    serde_json::to_value(attribution_report_v2(conn, project, scene).unwrap()).unwrap()
}

fn z() -> Value {
    json!({"chars":0,"human":0,"ai":0,"unknown":0,"unmarked":0,"aiRatio":0.0})
}

#[test]
fn attribution_v2_empty_project() {
    let conn = make_simple_db();
    insert_project(&conn, "p1", "Novel");
    assert_eq!(
        report(&conn, "p1", None),
        json!({"schemaVersion":2,"basis":"authorship-mark","unit":"utf16-code-unit","scope":"project","totals":z(),"uncountedRows":0,"byKind":{"scene":z(),"note":z(),"codexContent":z(),"codexSummary":z(),"snippet":z()},"byScene":[],"byModel":[],"note":NOTE})
    );
}

#[test]
fn attribution_v2_counts_each_kind() {
    let conn = make_simple_db();
    insert_project(&conn, "p1", "Novel");
    conn.execute("INSERT INTO tree_nodes (id,project_id,node_type,title,sort_order,content) VALUES ('s1','p1','scene','Scene','a1',?1),('n1','p1','note','Note','a0',?2),('f1','p1','folder','Folder','a2',?3)", [&doc("あい","ai",Some("m1")), &doc("うえお","human",None), &doc("フ","ai",Some("m9"))]).unwrap();
    insert_codex_entry(&conn, "e1", "p1", "Entry", "character");
    conn.execute(
        "UPDATE codex_entries SET content=?1, summary=?2 WHERE id='e1'",
        [&doc("か", "unknown", None), &doc("😀", "ai", Some("m2"))],
    )
    .unwrap();
    conn.execute("INSERT INTO codex_entry_phases (id,entry_id,label,content_override,summary_override) VALUES ('ph','e1','Phase',?1,'くけ')", [&doc("き","ai",Some("m1"))]).unwrap();
    conn.execute("INSERT INTO snippets (id,project_id,title,content) VALUES ('sn','p1','Snippet','<p><span data-authorship=\"ai\">こさ</span>し</p>')", []).unwrap();
    let r = report(&conn, "p1", None);
    assert_eq!(r["byKind"]["scene"]["ai"], 2);
    assert_eq!(r["byKind"]["note"]["human"], 3);
    assert_eq!(
        r["byKind"]["codexContent"],
        json!({"chars":2,"human":0,"ai":1,"unknown":1,"unmarked":0,"aiRatio":0.5})
    );
    assert_eq!(
        r["byKind"]["codexSummary"],
        json!({"chars":4,"human":0,"ai":2,"unknown":0,"unmarked":2,"aiRatio":0.5})
    );
    assert_eq!(
        r["byKind"]["snippet"],
        json!({"chars":3,"human":0,"ai":2,"unknown":0,"unmarked":1,"aiRatio":2.0/3.0})
    );
    assert_eq!(
        r["totals"],
        json!({"chars":14,"human":3,"ai":7,"unknown":1,"unmarked":3,"aiRatio":0.5})
    );
    assert_eq!(
        r["byScene"],
        json!([{"sceneId":"n1","sceneTitle":"Note","uncounted":false,"human":3,"ai":0,"unknown":0,"unmarked":0,"total":3},{"sceneId":"s1","sceneTitle":"Scene","uncounted":false,"human":0,"ai":2,"unknown":0,"unmarked":0,"total":2}])
    );
    assert_eq!(
        r["byModel"],
        json!([{"model":"m1","chars":3},{"model":"__unknown_model__","chars":2},{"model":"m2","chars":2}])
    );
}

#[test]
fn attribution_v2_excludes_hidden_and_unknown_codex() {
    let conn = make_simple_db();
    insert_project(&conn, "p1", "Novel");
    for (id, mode) in [
        ("vis", "mentioned"),
        ("bh", "hidden"),
        ("bu", "future-mode"),
        ("ou", "mentioned"),
    ] {
        insert_codex_entry(&conn, id, "p1", "secret-name", "character");
        conn.execute(
            "UPDATE codex_entries SET context_mode=?1,content=?2,summary=?3 WHERE id=?4",
            rusqlite::params![
                mode,
                doc("秘", "ai", Some("secret-model")),
                doc("秘", "ai", Some("secret-model")),
                id
            ],
        )
        .unwrap();
    }
    conn.execute(
        "UPDATE codex_entries SET content=?1,summary=?2 WHERE id='vis'",
        [
            &doc("あ", "ai", Some("v-base")),
            &doc("い", "ai", Some("v-sum")),
        ],
    )
    .unwrap();
    for (id, entry, mode, content, summary) in [
        (
            "vp",
            "vis",
            "always",
            Some(doc("う", "ai", Some("v-phase"))),
            Some(doc("え", "ai", Some("v-phase"))),
        ),
        (
            "vh",
            "vis",
            "hidden",
            Some(doc("秘", "ai", Some("secret-phase"))),
            Some(doc("秘", "ai", Some("secret-phase"))),
        ),
        (
            "bp",
            "bh",
            "always",
            Some(doc("秘", "ai", Some("secret-model"))),
            Some(doc("秘", "ai", Some("secret-model"))),
        ),
        (
            "op",
            "ou",
            "future-mode",
            Some(doc("秘", "ai", Some("secret-model"))),
            Some(doc("秘", "ai", Some("secret-model"))),
        ),
    ] {
        conn.execute("INSERT INTO codex_entry_phases (id,entry_id,label,context_mode_override,content_override,summary_override) VALUES (?1,?2,'phase',?3,?4,?5)", rusqlite::params![id,entry,mode,content,summary]).unwrap();
    }
    let r = report(&conn, "p1", None);
    assert_eq!(r["byKind"]["codexContent"]["chars"], 2);
    assert_eq!(r["byKind"]["codexSummary"]["chars"], 2);
    assert_eq!(r["totals"]["chars"], 4);
    assert_eq!(
        r["byModel"],
        json!([{"model":"v-phase","chars":2},{"model":"v-base","chars":1},{"model":"v-sum","chars":1}])
    );
    assert!(!r.to_string().contains("secret"));
}

#[test]
fn attribution_v2_excludes_hidden_notes() {
    let conn = make_simple_db();
    insert_project(&conn, "p1", "Novel");
    conn.execute("INSERT INTO tree_nodes (id,project_id,node_type,title,context_mode,content) VALUES ('h','p1','note','secret-note','hidden',?1),('u','p1','note','secret-note','future-mode',?1),('s','p1','note','Safe','suppress',?1),('scene','p1','scene','Scene','hidden',?1)", [&doc("合","ai",None)]).unwrap();
    let r = report(&conn, "p1", None);
    assert_eq!(r["byKind"]["note"]["chars"], 1);
    assert_eq!(r["byKind"]["scene"]["chars"], 1);
    assert_eq!(r["byScene"].as_array().unwrap().len(), 2);
    assert!(!r.to_string().contains("secret"));
    assert_eq!(
        report(&conn, "p1", Some("h")),
        report(&conn, "p1", Some("missing"))
    );
}

#[test]
fn attribution_v2_rejects_other_project_scene_id() {
    let conn = make_simple_db();
    for p in ["p1", "p2"] {
        insert_project(&conn, p, "Novel");
    }
    insert_scene(&conn, "s1", "p1", "S1", "draft");
    insert_scene(&conn, "s2", "p2", "S2", "draft");
    conn.execute(
        "UPDATE tree_nodes SET content=?1 WHERE id IN ('s1','s2')",
        [doc("合", "ai", None)],
    )
    .unwrap();
    assert_eq!(
        report(&conn, "p1", Some("s2")),
        report(&conn, "p1", Some("missing"))
    );
    let r = report(&conn, "p1", Some("s2"));
    assert_eq!(r["totals"], z());
    assert_eq!(r["byScene"], json!([]));
    assert_eq!(r["byModel"], json!([]));
    assert_eq!(report(&conn, "p1", Some("s1"))["totals"]["chars"], 1);
}

#[test]
fn attribution_v2_project_scope_ignores_other_project() {
    let conn = make_simple_db();
    insert_project(&conn, "p1", "One");
    insert_project(&conn, "p2", "Two");
    insert_scene(&conn, "s", "p2", "secret", "draft");
    conn.execute(
        "UPDATE tree_nodes SET content=?1 WHERE id='s'",
        [doc("合", "ai", Some("other-project"))],
    )
    .unwrap();
    insert_codex_entry(&conn, "e", "p2", "secret", "character");
    conn.execute(
        "UPDATE codex_entries SET content=?1",
        [doc("合", "ai", Some("other-project"))],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO codex_entry_phases (id,entry_id,label,content_override) VALUES ('ph','e','secret',?1)",
        [doc("合", "ai", Some("other-project"))],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO snippets (id,project_id,title,content) VALUES ('sn','p2','secret',?1)",
        [doc("合", "ai", Some("other-project"))],
    )
    .unwrap();
    let r = report(&conn, "p1", None);
    assert_eq!(r["totals"], z());
    assert_eq!(r["byScene"], json!([]));
    assert_eq!(r["byModel"], json!([]));
    assert!(!r.to_string().contains("other-project"));
}

#[test]
fn attribution_v2_scene_scope_counts_only_that_node() {
    let conn = make_simple_db();
    insert_project(&conn, "p1", "Novel");
    insert_scene(&conn, "s1", "p1", "S1", "draft");
    insert_scene(&conn, "s2", "p1", "S2", "draft");
    conn.execute(
        "UPDATE tree_nodes SET content=CASE id WHEN 's1' THEN ?1 ELSE ?2 END",
        [doc("あ", "ai", Some("m1")), doc("いい", "ai", Some("m2"))],
    )
    .unwrap();
    let r = report(&conn, "p1", Some("s1"));
    assert_eq!(r["scope"], "scene");
    assert!(r.get("byKind").is_none());
    assert_eq!(r["byScene"], json!([]));
    assert_eq!(r["totals"]["chars"], 1);
    assert_eq!(r["byModel"], json!([{"model":"m1","chars":1}]));
}

#[test]
fn attribution_v2_treats_default_braces_as_empty() {
    let conn = make_simple_db();
    insert_project(&conn, "p1", "Novel");
    insert_scene(&conn, "s", "p1", "Scene", "draft");
    conn.execute("UPDATE tree_nodes SET content='{}' WHERE id='s'", [])
        .unwrap();
    insert_codex_entry(&conn, "e", "p1", "Entry", "character");
    conn.execute(
        "UPDATE codex_entries SET content='{}',summary='{}' WHERE id='e'",
        [],
    )
    .unwrap();
    conn.execute("INSERT INTO codex_entry_phases (id,entry_id,label,content_override) VALUES ('ph','e','Phase','{}')",[]).unwrap();
    conn.execute(
        "INSERT INTO snippets (id,project_id,title,content) VALUES ('sn','p1','Snippet','{}')",
        [],
    )
    .unwrap();
    let r = report(&conn, "p1", None);
    for key in ["scene", "codexContent", "snippet"] {
        assert_eq!(r["byKind"][key], z());
    }
    assert_eq!(r["byKind"]["codexSummary"]["chars"], 2);
    assert_eq!(r["totals"]["chars"], 2);
    assert_eq!(r["byScene"], json!([]));
}

#[test]
fn attribution_v2_reads_scenes_and_codex_from_one_snapshot() {
    use rusqlite::hooks::{AuthAction, AuthContext, Authorization};

    let path =
        std::env::temp_dir().join(format!("mcp-attribution-v2-{}.db", uuid::Uuid::new_v4()));
    let seed = make_simple_db();
    insert_project(&seed, "p1", "Novel");
    insert_scene(&seed, "s", "p1", "Scene", "draft");
    seed.execute("UPDATE tree_nodes SET content = 'A' WHERE id = 's'", [])
        .unwrap();
    summary_entry(&seed, "p1", "e", "BB");
    seed.backup(
        rusqlite::MAIN_DB,
        &path,
        None::<fn(rusqlite::backup::Progress)>,
    )
    .unwrap();
    let mut reader = open_db(&path).unwrap();
    let writer_path = path.clone();
    // 場面を読み終え、Codex の SELECT を準備する時に両方をまとめて保存する。
    reader
        .authorizer(Some(move |ctx: AuthContext<'_>| {
            if let AuthAction::Read {
                table_name: "codex_entries",
                column_name: "summary",
            } = ctx.action
            {
                Connection::open(&writer_path)
                    .unwrap()
                    .execute_batch(
                        "BEGIN;
                         UPDATE tree_nodes SET content = 'CCCC' WHERE id = 's';
                         UPDATE codex_entries SET summary = 'DDDDD' WHERE id = 'e';
                         COMMIT;",
                    )
                    .unwrap();
            }
            Authorization::Allow
        }))
        .unwrap();
    let during = report(&reader, "p1", None);
    reader
        .authorizer(None::<fn(AuthContext<'_>) -> Authorization>)
        .unwrap();
    let after = report(&reader, "p1", None);
    drop(reader);
    std::fs::remove_file(path).unwrap();

    assert_eq!(during["totals"]["chars"], 3);
    assert_eq!(after["totals"]["chars"], 9);
}

#[test]
fn attribution_v2_reads_inside_caller_transaction() {
    let conn = make_simple_db();
    insert_project(&conn, "p1", "Novel");
    insert_scene(&conn, "s", "p1", "Scene", "draft");
    conn.execute(
        "UPDATE tree_nodes SET content=?1 WHERE id='s'",
        [doc("合", "ai", None)],
    )
    .unwrap();
    let _ = attribution_report_v2(&conn, "p1", None).unwrap();
    assert!(conn.is_autocommit());
    let tx = conn.unchecked_transaction().unwrap();
    let _ = attribution_report_v2(&tx, "p1", None).unwrap();
    assert!(!tx.is_autocommit());
    tx.commit().unwrap();
}

#[test]
fn attribution_v2_counts_split_surrogates_and_keeps_pairs_and_escapes() {
    let conn = make_simple_db();
    insert_project(&conn, "p1", "Novel");
    let cases = [
        (
            "split",
            r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"\ud83d","marks":[{"type":"authorship","attrs":{"source":"ai","model":"m1"}}]},{"type":"text","text":"\ude00"}]}]}"#,
        ),
        (
            "pair",
            r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"\ud83d\ude00","marks":[{"type":"authorship","attrs":{"source":"ai","model":"m2"}}]}]}]}"#,
        ),
        (
            "escaped",
            r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"\\ud83d","marks":[{"type":"authorship","attrs":{"source":"ai","model":"m3"}}]}]}]}"#,
        ),
        (
            "escaped-then-lone",
            r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"\\\ud83d","marks":[{"type":"authorship","attrs":{"source":"ai","model":"m4"}}]}]}]}"#,
        ),
    ];
    for (id, body) in cases {
        insert_scene(&conn, id, "p1", id, "draft");
        conn.execute("UPDATE tree_nodes SET content=?1 WHERE id=?2", [body, id])
            .unwrap();
    }
    let expected = [
        (
            "split",
            json!({"chars":2,"human":0,"ai":1,"unknown":0,"unmarked":1,"aiRatio":0.5}),
            json!([{"model":"m1","chars":1}]),
        ),
        (
            "pair",
            json!({"chars":2,"human":0,"ai":2,"unknown":0,"unmarked":0,"aiRatio":1.0}),
            json!([{"model":"m2","chars":2}]),
        ),
        (
            "escaped",
            json!({"chars":6,"human":0,"ai":6,"unknown":0,"unmarked":0,"aiRatio":1.0}),
            json!([{"model":"m3","chars":6}]),
        ),
        (
            "escaped-then-lone",
            json!({"chars":2,"human":0,"ai":2,"unknown":0,"unmarked":0,"aiRatio":1.0}),
            json!([{"model":"m4","chars":2}]),
        ),
    ];
    for (id, totals, models) in expected {
        let r = report(&conn, "p1", Some(id));
        assert_eq!(r["totals"], totals, "{id}");
        assert_eq!(r["byModel"], models, "{id}");
        assert_eq!(r["uncountedRows"], 0, "{id}");
    }
}

#[test]
fn attribution_v2_fixes_the_answers_for_the_four_edge_inputs() {
    let split = r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"\ud83d","marks":[{"type":"authorship","attrs":{"source":"ai","model":"m1"}}]},{"type":"text","text":"\ude00"}]}]}"#;
    for (body, uncounted, ai, unmarked) in [
        (r#"{"type":"doc","content":["#, 1, 0, 0),
        ("{これは本文}", 1, 0, 0),
        (split, 0, 1, 1),
        ("{}", 0, 0, 0),
    ] {
        let conn = make_simple_db();
        insert_project(&conn, "p1", "Novel");
        insert_scene(&conn, "s", "p1", "s", "draft");
        conn.execute("UPDATE tree_nodes SET content=?1 WHERE id='s'", [body])
            .unwrap();
        let r = report(&conn, "p1", None);
        assert_eq!(r["uncountedRows"], uncounted, "{body}");
        assert_eq!(r["totals"]["ai"], ai, "{body}");
        assert_eq!(r["totals"]["unmarked"], unmarked, "{body}");
        assert_eq!(r["totals"]["chars"], ai + unmarked, "{body}");
        if body == "{これは本文}" {
            assert_eq!(r["byScene"], json!([uncounted_row("s")]), "{body}");
        }
    }
}

fn uncounted_row(id: &str) -> Value {
    json!({"sceneId":id,"sceneTitle":id,"uncounted":true,"human":null,"ai":null,"unknown":null,"unmarked":null,"total":null})
}

#[test]
fn attribution_v2_does_not_count_unreadable_values_of_hidden_items() {
    let unreadable = r#"{"type":"doc""#;
    let conn = make_simple_db();
    insert_project(&conn, "p1", "Novel");
    insert_scene(&conn, "visible", "p1", "visible", "draft");
    conn.execute(
        "UPDATE tree_nodes SET content=?1 WHERE id='visible'",
        [unreadable],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO tree_nodes (id,project_id,node_type,title,context_mode,content) VALUES ('h','p1','note','secret-note','hidden',?1),('u','p1','note','secret-note','future-mode',?1)",
        [unreadable],
    )
    .unwrap();
    for (id, mode) in [
        ("vis", "mentioned"),
        ("bh", "hidden"),
        ("bu", "future-mode"),
        ("ou", "mentioned"),
    ] {
        insert_codex_entry(&conn, id, "p1", "secret-name", "character");
        conn.execute(
            "UPDATE codex_entries SET context_mode=?1 WHERE id=?2",
            [mode, id],
        )
        .unwrap();
        if id != "vis" {
            conn.execute(
                "UPDATE codex_entries SET content=?1,summary=?1 WHERE id=?2",
                [unreadable, id],
            )
            .unwrap();
        }
    }
    for (id, entry, mode) in [
        ("vh", "vis", "hidden"),
        ("bp", "bh", "always"),
        ("op", "ou", "future-mode"),
    ] {
        conn.execute(
            "INSERT INTO codex_entry_phases (id,entry_id,label,context_mode_override,content_override,summary_override) VALUES (?1,?2,'phase',?3,?4,?4)",
            [id, entry, mode, unreadable],
        )
        .unwrap();
    }
    let r = report(&conn, "p1", None);
    assert_eq!(r["uncountedRows"], 1);
    assert_eq!(r["byScene"], json!([uncounted_row("visible")]));
    assert!(!r.to_string().contains("secret"));
    for id in ["h", "u"] {
        assert_eq!(
            report(&conn, "p1", Some(id)),
            report(&conn, "p1", Some("missing")),
            "{id}"
        );
    }
}

#[test]
fn attribution_v2_does_not_count_unreadable_values_of_other_projects() {
    let unreadable = r#"{"type":"doc""#;
    let conn = make_simple_db();
    insert_project(&conn, "p1", "One");
    insert_project(&conn, "p2", "Two");
    insert_scene(&conn, "mine", "p1", "mine", "draft");
    insert_scene(&conn, "theirs", "p2", "other-project", "draft");
    conn.execute("UPDATE tree_nodes SET content=?1", [unreadable])
        .unwrap();
    insert_codex_entry(&conn, "e", "p2", "other-project", "character");
    conn.execute(
        "UPDATE codex_entries SET content=?1,summary=?1 WHERE id='e'",
        [unreadable],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO codex_entry_phases (id,entry_id,label,content_override,summary_override) VALUES ('ph','e','other-project',?1,?1)",
        [unreadable],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO snippets (id,project_id,title,content) VALUES ('sn','p2','other-project',?1)",
        [unreadable],
    )
    .unwrap();
    let r = report(&conn, "p1", None);
    assert_eq!(r["uncountedRows"], 1);
    assert_eq!(r["byScene"], json!([uncounted_row("mine")]));
    assert!(!r.to_string().contains("other-project"));
    assert_eq!(
        report(&conn, "p1", Some("theirs")),
        report(&conn, "p1", Some("missing"))
    );
}

#[test]
fn attribution_v2_counts_unreadable_content_and_summary_separately_for_codex_and_phase() {
    let unreadable = r#"{"type":"doc""#;
    let conn = make_simple_db();
    insert_project(&conn, "p1", "Novel");
    insert_codex_entry(&conn, "e", "p1", "Entry", "character");
    conn.execute(
        "UPDATE codex_entries SET context_mode='mentioned',content=?1,summary=?1 WHERE id='e'",
        [unreadable],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO codex_entry_phases (id,entry_id,label,context_mode_override,content_override,summary_override) VALUES ('ph','e','Phase','always',?1,?1)",
        [unreadable],
    )
    .unwrap();
    let r = report(&conn, "p1", None);
    assert_eq!(r["uncountedRows"], 4);
    assert_eq!(r["totals"], z());
}

#[test]
fn attribution_v2_counts_unreadable_values_apart_from_totals() {
    let conn = make_simple_db();
    insert_project(&conn, "p1", "Novel");
    let deep = format!(
        r#"{{"type":"doc","x":{}{}}}"#,
        "[".repeat(200),
        "]".repeat(200)
    );
    for id in ["broken", "deep", "ok"] {
        insert_scene(&conn, id, "p1", id, "draft");
    }
    conn.execute(
        "UPDATE tree_nodes SET content=?1 WHERE id='broken'",
        [r#"{"type":"doc","content":["#],
    )
    .unwrap();
    conn.execute(
        "UPDATE tree_nodes SET content=?1 WHERE id='deep'",
        [deep.as_str()],
    )
    .unwrap();
    conn.execute(
        "UPDATE tree_nodes SET content=?1 WHERE id='ok'",
        [doc("合", "ai", Some("m1"))],
    )
    .unwrap();
    insert_codex_entry(&conn, "e", "p1", "Entry", "character");
    conn.execute(
        "UPDATE codex_entries SET content=?1, summary=?2 WHERE id='e'",
        [r#"{"type":"doc""#, "くけ"],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO snippets (id,project_id,title,content) VALUES ('bad','p1','Bad',?1),('html','p1','Html','<p>あ</p>')",
        [r#"{"type":"doc""#],
    )
    .unwrap();
    let r = report(&conn, "p1", None);
    assert_eq!(r["uncountedRows"], 4);
    assert_eq!(
        r["totals"],
        json!({"chars":4,"human":0,"ai":1,"unknown":0,"unmarked":3,"aiRatio":0.25})
    );
    assert_eq!(r["byKind"]["codexContent"], z());
    assert_eq!(r["byKind"]["codexSummary"]["chars"], 2);
    assert_eq!(r["byKind"]["snippet"]["chars"], 1);
    assert_eq!(r["byModel"], json!([{"model":"m1","chars":1}]));
    assert_eq!(
        r["byScene"],
        json!([
            {"sceneId":"broken","sceneTitle":"broken","uncounted":true,"human":null,"ai":null,"unknown":null,"unmarked":null,"total":null},
            {"sceneId":"deep","sceneTitle":"deep","uncounted":true,"human":null,"ai":null,"unknown":null,"unmarked":null,"total":null},
            {"sceneId":"ok","sceneTitle":"ok","uncounted":false,"human":0,"ai":1,"unknown":0,"unmarked":0,"total":1}
        ])
    );
    let broken = report(&conn, "p1", Some("broken"));
    assert_eq!(broken["uncountedRows"], 1);
    assert_eq!(broken["totals"], z());
    assert_eq!(broken["byScene"], json!([]));
}

#[test]
fn attribution_v2_scene_scope_excludes_codex_and_snippets() {
    let conn = make_simple_db();
    insert_project(&conn, "p1", "Novel");
    insert_scene(&conn, "s1", "p1", "S1", "draft");
    conn.execute(
        "UPDATE tree_nodes SET content=?1 WHERE id='s1'",
        [doc("あ", "ai", Some("scene-model"))],
    )
    .unwrap();
    insert_codex_entry(&conn, "e", "p1", "Entry", "character");
    conn.execute(
        "UPDATE codex_entries SET content=?1, summary=?2 WHERE id='e'",
        [
            doc("い", "ai", Some("codex-model")),
            doc("う", "ai", Some("summary-model")),
        ],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO snippets (id,project_id,title,content) VALUES ('sn','p1','Snippet','<p><span data-authorship=\"ai\" model=\"snippet-model\">え</span></p>')",
        [],
    )
    .unwrap();
    let scene = report(&conn, "p1", Some("s1"));
    assert_eq!(
        scene["totals"],
        json!({"chars":1,"human":0,"ai":1,"unknown":0,"unmarked":0,"aiRatio":1.0})
    );
    assert_eq!(scene["byModel"], json!([{"model":"scene-model","chars":1}]));
    assert!(!scene.to_string().contains("codex-model"));
    assert!(!scene.to_string().contains("snippet-model"));
    assert_eq!(report(&conn, "p1", None)["totals"]["chars"], 4);
}
