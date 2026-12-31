use super::*;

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
