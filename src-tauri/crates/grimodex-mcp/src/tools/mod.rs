pub mod chat;
pub mod chronicle;
pub mod codex;
pub mod context;
pub mod foreshadow;
pub mod lint;
pub(crate) mod mention_spans;
pub mod project;
pub mod scene;
pub mod search;
pub mod snippets;
pub mod stats;
pub mod timeline;
pub mod tree;

#[cfg(test)]
pub(crate) mod policy_gate_tests;

#[cfg(test)]
fn write_result_body(result: rmcp::model::CallToolResult) -> serde_json::Value {
    let result = serde_json::to_value(result).unwrap();
    let blocks = result["content"].as_array().unwrap();
    assert_eq!(blocks.len(), 1);
    assert_eq!(blocks[0]["type"], "text");
    serde_json::from_str(blocks[0]["text"].as_str().unwrap()).unwrap()
}

#[cfg(test)]
fn assert_body_authorship(
    conn: &rusqlite::Connection,
    span_query: &str,
    id: &str,
    content: &str,
    paragraphs: &[&str],
    expected_len: i64,
) {
    use serde_json::{json, Value};

    let (from, to, source, model, timestamp, chat_id, trace_id) = conn
        .query_row(span_query, [id], |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, i64>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, Option<String>>(5)?,
                row.get::<_, Option<String>>(6)?,
            ))
        })
        .unwrap();
    assert_eq!((from, to), (0, expected_len));
    assert_eq!(source, "ai");
    assert_eq!(model, "__lane_content__");
    assert_eq!((chat_id, trace_id), (None, None));
    chrono::DateTime::parse_from_rfc3339(&timestamp).unwrap();

    let doc: Value = serde_json::from_str(content).unwrap();
    let blocks = doc["content"].as_array().unwrap();
    assert_eq!(blocks.len(), paragraphs.len());
    let mut marked_len = 0;
    for (block, text) in blocks.iter().zip(paragraphs) {
        assert_eq!(block["type"], "paragraph");
        let nodes = block["content"].as_array().unwrap();
        assert_eq!(nodes.len(), 1);
        let node = &nodes[0];
        assert_eq!(node["type"], "text");
        assert_eq!(node["text"], *text);
        assert_eq!(
            node["marks"],
            json!([{"type": "authorship", "attrs": {
                "source": source, "model": null, "timestamp": timestamp,
                "chatMessageId": null, "traceId": null
            }}])
        );
        marked_len += node["text"].as_str().unwrap().encode_utf16().count() as i64;
    }
    assert_eq!(marked_len, to - from);
}
