use super::*;

#[test]
fn blank_tag_is_not_a_clear_command() {
    let w = Work::new();
    let mut c = w.start();
    let e = c.ok(
        "create_codex_entry",
        json!({"request_id":"new","type_slug":"character","name":"Test","tags":["First","Second"]}),
    );
    let detail = json!({"entry_id":e["id"]});
    let before = c.ok("get_codex_entry", detail.clone());
    assert_eq!(before[0]["tags"], json!(["First", "Second"]));
    let res = c.call(
        "update_codex_entry",
        json!({"request_id":"change","entry_id":e["id"],"base_version":e["version"],"tags":["　"]}),
    );
    let after = c.ok("get_codex_entry", detail.clone());
    assert_eq!(
        after[0]["tags"],
        before[0]["tags"],
        "success={}, version {} -> {}",
        res.is_ok(),
        e["version"],
        after[0]["version"]
    );
    assert_eq!(after[0]["version"], before[0]["version"]);
    assert_eq!(res.unwrap_err()["code"], -32602);

    let renamed = c.ok(
        "update_codex_entry",
        json!({
            "request_id": "rename", "entry_id": e["id"],
            "base_version": e["version"], "name": "Renamed"
        }),
    );
    let updated = c.ok("get_codex_entry", detail.clone());
    assert_eq!(updated[0]["name"], "Renamed");
    assert_eq!(updated[0]["tags"], before[0]["tags"]);

    let mixed = c.ok(
        "update_codex_entry",
        json!({
            "request_id": "mixed", "entry_id": e["id"],
            "base_version": renamed["version"], "tags": ["　", " Third ", "\t"]
        }),
    );
    let replaced = c.ok("get_codex_entry", detail.clone());
    assert_eq!(replaced[0]["tags"], json!(["Third"]));

    let mut clear = json!({
        "request_id": "clear", "entry_id": e["id"], "base_version": mixed["version"], "tags": []
    });
    c.ok("update_codex_entry", clear.clone());
    let cleared = c.ok("get_codex_entry", detail);
    assert_eq!(cleared[0]["tags"], json!([]));

    // 空白だけの配列を、同じ request_id の全解除の再送としても受け付けない。
    clear["tags"] = json!(["", " \t", "　"]);
    let error = c.call("update_codex_entry", clear).unwrap_err();
    assert_eq!(error["code"], -32602);
}

#[test]
fn markdown_keeps_indentation_and_windows_paragraphs() {
    let w = Work::new();
    let mut c = w.start();
    let mut saved = Vec::new();
    for (tool, key, sep) in [
        ("create_codex_entry", "entry", "\n\n"),
        ("create_snippet", "snippet", "\r\n\r\n"),
    ] {
        let mut args = json!({"request_id":key,"content":format!("　甲{sep}　乙")});
        let sql = if key == "entry" {
            args["type_slug"] = json!("character");
            args["name"] = json!(key);
            "SELECT content FROM codex_entries WHERE id=?1"
        } else {
            args["title"] = json!(key);
            "SELECT content FROM snippets WHERE id=?1"
        };
        let response = c.ok(tool, args);
        let raw: String = w
            .db()
            .query_row(sql, [response["id"].as_str().unwrap()], |r| r.get(0))
            .unwrap();
        let doc: Value = serde_json::from_str(&raw).unwrap();
        let paragraphs: Vec<_> = doc["content"]
            .as_array()
            .unwrap()
            .iter()
            .map(|p| p["content"][0]["text"].clone())
            .collect();
        saved.push(paragraphs);
    }
    assert_eq!(json!(saved), json!([["　甲", "　乙"], ["　甲", "　乙"]]));
}

#[test]
fn codex_read_modify_write_preserves_paragraphs() {
    let w = Work::new();
    let mut c = w.start();
    let e = c.ok(
        "create_codex_entry",
        json!({"request_id":"new","type_slug":"character","name":"Test","content":"Alpha\n\nBeta"}),
    );
    let paragraphs = || {
        w.db()
            .query_row(
                "SELECT json_array_length(content,'$.content') FROM codex_entries WHERE id=?1",
                [e["id"].as_str().unwrap()],
                |r| r.get::<_, i64>(0),
            )
            .unwrap()
    };
    assert_eq!(paragraphs(), 2);
    let read = c.ok("get_codex_entry", json!({"entry_id":e["id"]}));
    let body = read[0]["content"].as_str().unwrap();
    c.ok("update_codex_entry",json!({"entry_id":e["id"],"request_id":"change","base_version":read[0]["version"],"content":body.replace("Beta","Gamma")}));
    assert_eq!(paragraphs(), 2, "MCP read {body:?}");
    let saved = c.ok("get_codex_entry", json!({"entry_id":e["id"]}));
    assert_eq!(saved[0]["content"], "Alpha\n\nGamma");
}

#[test]
fn codex_edit_preserves_untouched_blocks_in_order() {
    let w = Work::new();
    let doc = json!({"type":"doc", "content":[
        {"type":"heading", "attrs":{"level":2}, "content":[{"type":"text", "text":"Title"}]},
        {"type":"paragraph", "content":[{"type":"text", "text":"Alpha"}]},
        {"type":"paragraph"},
        {"type":"paragraph", "content":[{"type":"text", "text":"Beta"}]},
        {"type":"paragraph", "content":[{"type":"ruby", "attrs":{"base":"漢字", "annotation":"かんじ"}}]},
        {"type":"paragraph", "content":[{"type":"text", "text":"Gamma"}]}
    ]});
    // Markdown 経由では作れないノードを含む本文を、MCP で更新できる設定として用意する。
    grimodex_db::agent_writes::agent_codex_create_impl(
        &grimodex_db::Database::new(&w.0.join("grimodex.db")).unwrap(),
        serde_json::from_value(json!({
            "requestId":"new", "entryId":"mixed", "projectId":"p1", "sessionId":"test", "surface":"mcp",
            "typeSlug":"character", "name":"Test", "content":doc.to_string(), "authorshipSpans":[]
        }))
        .unwrap(),
    )
    .unwrap();

    let mut c = w.start();
    let read = c.ok("get_codex_entry", json!({"entry_id":"mixed"}));
    let body = read[0]["content"].as_str().unwrap();
    c.ok(
        "update_codex_entry",
        json!({
            "entry_id":"mixed", "request_id":"change", "base_version":read[0]["version"],
            "content":body.replace("Beta", "Edited")
        }),
    );
    let saved = c.ok("get_codex_entry", json!({"entry_id":"mixed"}));
    let blocks: Vec<_> = saved[0]["content"]
        .as_str()
        .unwrap()
        .split("\n\n")
        .filter(|block| !block.is_empty())
        .collect();
    assert_eq!(
        blocks,
        ["## Title", "Alpha", "Edited", "{漢字|かんじ}", "Gamma"]
    );
}

fn human(text: &str) -> Value {
    json!({"type":"paragraph", "content":[{"type":"text", "text":text, "marks":[
        {"type":"authorship", "attrs":{"source":"human", "timestamp":"2026-01-01T00:00:00Z"}}
    ]}]})
}

fn seed_body(w: &Work, blocks: &[Value]) {
    let doc = json!({"type":"doc", "content":blocks});
    grimodex_db::agent_writes::agent_codex_create_impl(
        &grimodex_db::Database::new(&w.0.join("grimodex.db")).unwrap(),
        serde_json::from_value(json!({
            "requestId":"new", "entryId":"body", "projectId":"p1", "sessionId":"test", "surface":"mcp",
            "typeSlug":"character", "name":"Test", "content":doc.to_string(), "authorshipSpans":[]
        }))
        .unwrap(),
    )
    .unwrap();
}

fn stored_body(w: &Work) -> Value {
    let raw: String = w
        .db()
        .query_row(
            "SELECT content FROM codex_entries WHERE id='body'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    serde_json::from_str(&raw).unwrap()
}

fn edit_body(w: &Work, blocks: &[Value], edit: impl FnOnce(&str) -> String) -> Value {
    seed_body(w, blocks);
    let mut c = w.start();
    let read = c.ok("get_codex_entry", json!({"entry_id":"body"}));
    let args = json!({
        "entry_id":"body", "request_id":"change", "base_version":read[0]["version"],
        "content":edit(read[0]["content"].as_str().unwrap())
    });
    let receipt = c.ok("update_codex_entry", args.clone());
    assert_eq!(c.ok("update_codex_entry", args), receipt);
    stored_body(w)
}

fn content_spans(w: &Work) -> Vec<(i64, i64, String, String)> {
    w.db()
        .prepare(
            "SELECT from_pos, to_pos, source, timestamp FROM authorship_spans
             WHERE codex_entry_id='body' AND phase_id IS NULL AND model=?1 ORDER BY from_pos",
        )
        .unwrap()
        .query_map([grimodex_core::writes::LANE_CONTENT_MODEL], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))
        })
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap()
}

#[test]
fn codex_edit_keeps_heading_and_ruby_as_nodes() {
    let w = Work::new();
    let blocks = [
        json!({"type":"heading", "attrs":{"level":2}, "content":[{"type":"text", "text":"Title"}]}),
        human("Alpha"),
        json!({"type":"paragraph", "content":[{"type":"ruby", "attrs":{"base":"漢字", "annotation":"かんじ"}}]}),
        human("Gamma"),
    ];
    let doc = edit_body(&w, &blocks, |body| {
        assert_eq!(body, "## Title\n\nAlpha\n\n{漢字|かんじ}\n\nGamma");
        body.replace("Alpha", "Edited")
    });
    assert_eq!(doc["content"][0], blocks[0]);
    assert_eq!(doc["content"][2], blocks[2]);
    assert_eq!(content_spans(&w)[0].0, 5);
}

#[test]
fn codex_edit_stamps_only_new_text_and_its_utf16_span() {
    let w = Work::new();
    let blocks = [human("甲🍎"), human("乙")];
    let doc = edit_body(&w, &blocks, |body| body.replace('乙', "変更"));
    assert_eq!(doc["content"][0], blocks[0]);
    let text = &doc["content"][1]["content"][0];
    assert_eq!(text["text"], "変更");
    let mark = &text["marks"][0];
    assert_eq!(mark["type"], "authorship");
    assert_eq!(mark["attrs"]["source"], "ai");
    let ts = mark["attrs"]["timestamp"].as_str().unwrap();
    assert!(!ts.is_empty());
    assert_eq!(content_spans(&w), [(3, 5, "ai".into(), ts.into())]);
}

#[test]
fn codex_edit_preserves_untouched_authorship_counts() {
    use grimodex_core::authorship_count::count_doc;
    let w = Work::new();
    let blocks = [human("前"), human("人の文章"), human("後")];
    let count_middle = |block: &Value| count_doc(&json!({"type":"doc", "content":[block]}));
    let before = count_middle(&blocks[1]);
    assert_eq!(before.human, 4);
    let doc = edit_body(&w, &blocks, |_| "a\n\n人の文章\n\nbb".into());
    assert_eq!(count_middle(&doc["content"][1]), before);
    assert_eq!(count_doc(&doc).ai, 3);
    let spans = content_spans(&w);
    assert_eq!(spans.len(), 2);
    for ((from, to, source, ts), (start, end, i)) in spans.iter().zip([(0, 1, 0), (5, 7, 2)]) {
        assert_eq!((*from, *to, source.as_str()), (start, end, "ai"));
        assert_eq!(
            doc["content"][i]["content"][0]["marks"][0]["attrs"]["timestamp"],
            *ts
        );
    }
}

fn ai_chars(w: &Work, c: &mut Client) -> (i64, i64) {
    // projectStats と同じく、作品内の Codex の AI 行を UTF-16 で合計する。
    let rows = w.db().query_row(
        "SELECT COALESCE(SUM(a.to_pos - a.from_pos), 0) FROM authorship_spans a
         JOIN codex_entries e ON e.id = a.codex_entry_id WHERE e.project_id = 'p1' AND a.source = 'ai'",
        [], |r| r.get(0),
    ).unwrap();
    let report = c.ok("get_attribution_report", json!({}));
    let ai = report["by_source"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["source"] == "ai");
    (rows, ai.and_then(|s| s["char_count"].as_i64()).unwrap_or(0))
}

#[test]
fn codex_edit_replaces_the_body_if_a_row_covers_even_one_unmarked_character() {
    let w = Work::new();
    let mut first = human("🍎");
    first["content"]
        .as_array_mut()
        .unwrap()
        .push(json!({"type":"text","text":"甲乙"}));
    seed_body(&w, &[first, human("人"), human("末")]);
    w.db()
        .execute(
            "INSERT INTO authorship_spans(id,codex_entry_id,from_pos,to_pos,source,model,timestamp)
         VALUES('old','body',3,4,'ai','__lane_content__','2026-01-01T00:00:00Z')",
            [],
        )
        .unwrap();
    let mut c = w.start();
    assert_eq!(ai_chars(&w, &mut c), (1, 1));
    c.ok("update_codex_entry", json!({"entry_id":"body","base_version":1,"request_id":"edit","content":"🍎甲乙\n\n人\n\n改"}));
    assert_eq!(
        grimodex_core::authorship_count::count_doc(&stored_body(&w)).ai,
        6
    );
    assert_eq!(ai_chars(&w, &mut c), (6, 6));
}

#[test]
fn codex_edit_rebuilds_all_ai_rows_without_marking_human_or_unknown_text() {
    let w = Work::new();
    let mut ai = human("保存🍎");
    ai["content"][0]["marks"][0]["attrs"] = json!({"source":"ai","model":"model-a",
        "timestamp":"2026-01-01T00:00:00Z","chatMessageId":"msg","traceId":"trace"});
    let mut unknown = human("不明");
    unknown["content"][0]["marks"][0]["attrs"]["source"] = json!("unknown");
    // AI 行と端だけが接する無印の文字は、全文置換の理由にならない。
    let unmarked = json!({"type":"paragraph","content":[{"type":"text","text":"前"}]});
    let blocks = [unmarked, ai, human("人"), unknown];
    seed_body(&w, &blocks);
    w.db()
        .execute(
            "INSERT INTO authorship_spans(id,codex_entry_id,from_pos,to_pos,source,model,timestamp)
         VALUES('old','body',1,5,'ai','__lane_content__','2026-01-01T00:00:00Z')",
            [],
        )
        .unwrap();
    let mut c = w.start();
    assert_eq!(ai_chars(&w, &mut c), (4, 4));
    let args = json!({"entry_id":"body","base_version":1,"request_id":"edit","content":"変更\n\n保存🍎\n\n人\n\n不明"});
    let receipt = c.ok("update_codex_entry", args.clone());
    assert_eq!(c.ok("update_codex_entry", args), receipt);
    let doc = stored_body(&w);
    assert_eq!(&doc["content"].as_array().unwrap()[1..], &blocks[1..]);
    assert_eq!(ai_chars(&w, &mut c), (6, 6));
    let rows = content_spans(&w);
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[1], (2, 6, "ai".into(), "2026-01-01T00:00:00Z".into()));
    let ids: (String, String) = w.db().query_row(
        "SELECT chat_msg_id, trace_id FROM authorship_spans WHERE codex_entry_id='body' AND from_pos=2",
        [], |r| Ok((r.get(0)?, r.get(1)?)),
    ).unwrap();
    assert_eq!(ids, ("msg".into(), "trace".into()));
    c.ok("update_codex_entry", json!({"entry_id":"body","base_version":2,"request_id":"move","content":"人\n\n保存🍎\n\n不明"}));
    assert_eq!(
        content_spans(&w),
        [(1, 5, "ai".into(), "2026-01-01T00:00:00Z".into())]
    );
}

#[test]
fn codex_edit_replays_after_delete_but_not_while_hidden() {
    let w = Work::new();
    seed_body(&w, &[human("人"), human("旧")]);
    let mut c = w.start();
    let mut args =
        json!({"entry_id":"body","base_version":1,"request_id":"edit","content":"人\n\n新"});
    let receipt = c.ok("update_codex_entry", args.clone());
    args["request_id"] = json!("stale");
    let error = c.call("update_codex_entry", args.clone()).unwrap_err();
    assert!(error["message"]
        .as_str()
        .unwrap()
        .contains("version conflict"));
    args["request_id"] = json!("edit");
    let before = stored_body(&w);
    w.db()
        .execute(
            "UPDATE codex_entries SET context_mode='hidden' WHERE id='body'",
            [],
        )
        .unwrap();
    assert!(c.call("update_codex_entry", args.clone()).is_err());
    assert!(c
        .call(
            "update_codex_entry",
            json!({"entry_id":"body","request_id":"hidden","base_version":2,"content":"改"})
        )
        .is_err());
    assert_eq!(stored_body(&w), before);
    w.db()
        .execute("DELETE FROM codex_entries WHERE id='body'", [])
        .unwrap();
    assert_eq!(c.ok("update_codex_entry", args.clone()), receipt);
    args["content"] = json!("違う");
    assert!(c.call("update_codex_entry", args).is_err());
}

#[test]
fn codex_edit_without_content_keeps_the_body_and_rows() {
    let w = Work::new();
    seed_body(&w, &[human("人")]);
    let mut c = w.start();
    c.ok(
        "update_codex_entry",
        json!({"entry_id":"body","base_version":1,"request_id":"edit","content":"人\n\n新"}),
    );
    let before = (stored_body(&w), content_spans(&w));
    c.ok("update_codex_entry", json!({"entry_id":"body","base_version":2,"request_id":"meta","tags":["tag"],"summary":"要約"}));
    assert_eq!((stored_body(&w), content_spans(&w)), before);
}

#[test]
fn codex_edit_keeps_repeated_human_replies_between_their_neighbors() {
    let w = Work::new();
    let mut blocks = [
        human("はい。"),
        human("前"),
        human("はい。"),
        human("はい。"),
        human("後"),
    ];
    blocks[0]["content"][0]["marks"][0]["attrs"]["source"] = json!("ai");
    let doc = edit_body(&w, &blocks, |_| "はい。\n\n前\n\nはい。\n\n後".into());
    assert_eq!(doc["content"][0], blocks[0]);
    assert_eq!(doc["content"][2], blocks[2]);
}

#[test]
fn codex_edit_reuses_a_duplicate_only_once() {
    let w = Work::new();
    let blocks = [human("same")];
    let doc = edit_body(&w, &blocks, |body| format!("{body}\n\n{body}"));
    assert_eq!(doc["content"][0], blocks[0]);
    assert_eq!(
        doc["content"][1]["content"][0]["marks"][0]["attrs"]["source"],
        "ai"
    );
    assert_eq!(content_spans(&w)[0].0, 4);
}

#[test]
fn codex_edit_matches_in_order_then_reuses_moves_from_the_front() {
    let w = Work::new();
    let mut blocks = [human("x"), human("a"), human("x"), human("b"), human("c")];
    blocks[2]["content"][0]["marks"][0]["attrs"]["source"] = json!("unknown");
    let doc = edit_body(&w, &blocks, |_| "c\n\na\n\nx\n\nb\n\nx".into());
    for (i, j) in [4, 1, 2, 3, 0].into_iter().enumerate() {
        assert_eq!(doc["content"][i], blocks[j]);
    }
    assert!(content_spans(&w).is_empty());
}

#[test]
fn codex_edit_keeps_empty_after_surviving_predecessor() {
    let w = Work::new();
    let blocks = [human("a"), json!({"type":"paragraph"}), human("b")];
    let doc = edit_body(&w, &blocks, |_| "a\n\nx\n\nb".into());
    assert_eq!(doc["content"][1], blocks[1]);
    assert_eq!(doc["content"][2]["content"][0]["text"], "x");
}

#[test]
fn codex_edit_moves_empty_before_next_survivor() {
    let w = Work::new();
    let blocks = [
        human("a"),
        json!({"type":"paragraph"}),
        human("b"),
        human("c"),
    ];
    let doc = edit_body(&w, &blocks, |_| "x\n\ny\n\nc".into());
    assert_eq!(doc["content"][2], blocks[1]);
    assert_eq!(doc["content"][3], blocks[3]);
}

#[test]
fn codex_edit_keeps_empty_at_end_without_survivor() {
    let w = Work::new();
    let blocks = [
        human("a"),
        json!({"type":"paragraph"}),
        json!({"type":"paragraph","content":[]}),
    ];
    let doc = edit_body(&w, &blocks, |_| "x\n\ny".into());
    assert_eq!(&doc["content"].as_array().unwrap()[2..], &blocks[1..]);
}

#[test]
fn codex_edit_keeps_invisible_mentions_and_scene_beat() {
    let w = Work::new();
    let mention = json!({"type":"mention","attrs":{"id":"hidden","label":"不可視","kind":"codex"}});
    let blocks = [
        json!({"type":"paragraph","content":[mention]}),
        json!({"type":"paragraph","content":[{"type":"text","text":"a"},mention,{"type":"text","text":"b"}]}),
        json!({"type":"sceneBeat","content":[{"type":"text","text":"beat"}]}),
        human("c"),
    ];
    let doc = edit_body(&w, &blocks, |body| {
        assert_eq!(body, "\n\nab\n\n\n\nc");
        body.replace('c', "new")
    });
    assert_eq!(doc["content"].as_array().unwrap().len(), 4);
    assert_eq!(&doc["content"].as_array().unwrap()[..3], &blocks[..3]);
    assert_eq!(content_spans(&w)[0].0, 6);
}

#[test]
fn codex_edit_keeps_blank_lines_inside_an_unchanged_block() {
    let w = Work::new();
    let blocks = [
        json!({"type":"codeBlock","content":[{"type":"text","text":"one\n\ntwo"}]}),
        human("last"),
    ];
    let doc = edit_body(&w, &blocks, |body| body.replace("last", "end"));
    assert_eq!(doc["content"][0], blocks[0]);
    assert_eq!(doc["content"].as_array().unwrap().len(), 2);
}

#[test]
fn codex_edit_distinguishes_two_paragraphs_from_two_breaks() {
    let w = Work::new();
    let blocks = [
        human("a"),
        human("b"),
        json!({"type":"paragraph","content":[
            {"type":"text","text":"a"},{"type":"hardBreak"},{"type":"hardBreak"},{"type":"text","text":"b"}
        ]}),
        human("last"),
    ];
    let doc = edit_body(&w, &blocks, |body| body.replace("last", "end"));
    assert_eq!(&doc["content"].as_array().unwrap()[..3], &blocks[..3]);
    assert_eq!(content_spans(&w)[0].0, 4);
}

#[test]
fn stale_external_event_delete_restores_its_links_from_undo() {
    let w = Work::new();
    w.db().execute(
        "INSERT INTO tree_nodes(id,project_id,node_type,title,content) VALUES('s1','p1','scene','One','{\"type\":\"doc\",\"content\":[]}')",
        [],
    ).unwrap();
    let mut c = w.start();
    let mut new_event = |key: &str| {
        c.ok(
            "create_event",
            json!({"request_id":key,"title":key,"start_time":1,"precision":"exact"}),
        )
    };
    let e = new_event("first");
    let f = new_event("second");
    c.ok(
        "stamp_scene_event",
        json!({"request_id":"stamp","event_id":e["id"],"scene_id":"s1"}),
    );
    c.ok(
        "add_event_relation",
        json!({"request_id":"add","cause_event_id":e["id"],"effect_event_id":f["id"]}),
    );
    let links = || {
        let db = w.db();
        let rows = |sql: &str| -> Vec<Vec<String>> {
            db.prepare(sql)
                .unwrap()
                .query_map([], |r| {
                    (0..r.as_ref().column_count()).map(|i| r.get(i)).collect()
                })
                .unwrap()
                .collect::<Result<_, _>>()
                .unwrap()
        };
        (
            rows("SELECT scene_id,event_id,incarnation_token,kind FROM scene_events ORDER BY scene_id,event_id"),
            rows("SELECT project_id,cause_event_id,effect_event_id FROM event_relations ORDER BY cause_event_id,effect_event_id"),
        )
    };
    let before = links();
    assert_eq!((before.0.len(), before.1.len()), (1, 1));
    let deleted = c.ok(
        "delete_event",
        json!({"request_id":"del","event_id":e["id"],"base_version":e["version"]}),
    );
    assert_eq!(links(), (vec![], vec![]));
    grimodex_db::agent_writes::agent_undo_journal_impl(
        &grimodex_db::Database::new(&w.0.join("grimodex.db")).unwrap(),
        serde_json::from_value(json!({
            "requestId":"undo-1", "projectId":"p1", "sessionId":"probe-session",
            "journalId":deleted["undoJournalId"], "direction":"undo", "authorityRoute":"history-replay",
            "origin":"undo", "caller":"undo-redo-command",
            "controls":["original-transaction","journal-lineage","typed-writer","occ","change-event","change-feed"]
        })).unwrap(),
    ).unwrap();
    assert_eq!(links(), before);
}

// 両版の実行ファイルに同じ stdio 要求を送り、起動と初期化は計測しない。
fn timed_codex_update(binary: &std::ffi::OsStr, blocks: &[Value], body: &str) -> (Duration, Value) {
    let w = Work::new();
    seed_body(&w, blocks);
    let mut child = Command::new(binary)
        .env_clear()
        .env("HOME", &w.0)
        .env("TMPDIR", &w.0)
        .arg("--workspace")
        .arg(&w.0)
        .args(["--project", "p1"])
        .arg("--profile-egress-file")
        .arg(w.0.join("profile-egress.json"))
        .arg("--license-file")
        .arg(w.0.join("license.json"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let input = child.stdin.take().unwrap();
    let out = child.stdout.take().unwrap();
    let (tx, rx) = channel();
    std::thread::spawn(move || {
        for line in BufReader::new(out).lines().map_while(Result::ok) {
            if tx.send(line).is_err() {
                break;
            }
        }
    });
    let mut c = Client {
        child,
        input,
        rx,
        id: 0,
    };
    c.request("initialize", json!({"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"local","version":"1"}}));
    writeln!(
        c.input,
        "{}",
        json!({"jsonrpc":"2.0","method":"notifications/initialized"})
    )
    .unwrap();
    let args = json!({"entry_id":"body", "request_id":"change", "base_version":1, "content":body});
    let start = std::time::Instant::now();
    let receipt = c.ok("update_codex_entry", args);
    let elapsed = start.elapsed();
    assert_eq!(receipt["version"], 2);
    (elapsed, stored_body(&w))
}

#[test]
fn codex_update_reverses_paragraphs_across_the_lcs_limit() {
    let current = std::ffi::OsStr::new(env!("CARGO_BIN_EXE_grimodex-mcp"));
    for n in [2000, 2001] {
        let mut text: Vec<_> = (0..n).map(|i| format!("本文{i}")).collect();
        let blocks: Vec<_> = text.iter().map(|s| human(s)).collect();
        text.reverse();
        let (elapsed, doc) = timed_codex_update(current, &blocks, &text.join("\n\n"));
        eprintln!("reverse {n} x {n}: {elapsed:?}");
        assert!(doc["content"]
            .as_array()
            .unwrap()
            .iter()
            .eq(blocks.iter().rev()));
    }
}

#[test]
#[ignore = "GRIMODEX_MCP_BASELINE に同じ設定でビルドした変更前の実行ファイルを指定"]
fn codex_update_2000_paragraphs() {
    let baseline = std::env::var_os("GRIMODEX_MCP_BASELINE").unwrap();
    let current = std::ffi::OsStr::new(env!("CARGO_BIN_EXE_grimodex-mcp"));
    assert_ne!(baseline, current);
    let mut text: Vec<_> = (0..2000).map(|i| format!("本文{i}")).collect();
    let blocks: Vec<_> = text.iter().map(|s| human(s)).collect();
    text[1000] = "変更".into();
    let body = text.join("\n\n");
    let (old, _) = timed_codex_update(&baseline, &blocks, &body);
    let (new, doc) = timed_codex_update(current, &blocks, &body);
    let ratio = new.as_secs_f64() / old.as_secs_f64();
    eprintln!("baseline={old:?}, current={new:?}, ratio={ratio:.3}");
    assert!(ratio <= 2.0);
    assert_eq!(doc["content"][1000]["content"][0]["text"], "変更");
    assert_eq!(doc["content"][999], blocks[999]);
}
