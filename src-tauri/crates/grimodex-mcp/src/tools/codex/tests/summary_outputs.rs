use super::*;
use crate::tools::{context, search};
use grimodex_core::summary_document::{summary_doc_from_plain, summary_plain_opt};
use serde_json::Value;

const BODY: &str = "BODY-7Q2-FALLBACK";

fn world() -> GrimodexServer {
    let server = make_writable_server();
    seed_phase_entry(&server);
    let conn = server.conn.lock().unwrap();
    conn.execute_batch(
        "INSERT INTO tree_nodes (id,project_id,node_type,title,sort_order) VALUES ('s','p1','scene','S','a');
         INSERT INTO codex_entries (id,project_id,name,type,parent_id) VALUES
         ('child','p1','Child','lore','e-aria'), ('src','p1','Ar','place',NULL);
         UPDATE codex_entries SET created_at='a', updated_at='b';
         UPDATE codex_entries SET context_mode='always' WHERE id='e-aria';
         INSERT INTO codex_tags (id,project_id,name) VALUES ('tag','p1','X');
         INSERT INTO codex_entry_tags VALUES ('e-aria','tag');",
    ).unwrap();
    conn.execute(
        "UPDATE codex_entries SET content=? WHERE id='e-aria'",
        [summary_doc_from_plain(BODY)],
    )
    .unwrap();
    drop(conn);
    server
}

fn text(result: CallToolResult) -> String {
    serde_json::to_value(result).unwrap()["content"][0]["text"]
        .as_str()
        .unwrap()
        .to_owned()
}

async fn outputs(server: &GrimodexServer, stored: Option<&str>) -> [String; 6] {
    {
        let conn = server.conn.lock().unwrap();
        conn.execute(
            "UPDATE codex_entries SET summary=? WHERE id IN ('e-aria','child')",
            [stored],
        )
        .unwrap();
        conn.execute(
            "UPDATE codex_entry_phases SET summary_override=? WHERE id='ph-ok'",
            [stored],
        )
        .unwrap();
    }
    [
        text(
            list_codex_entries(
                server,
                ListCodexParams {
                    type_slug: Some("character".into()),
                    tag: None,
                },
            )
            .await
            .unwrap(),
        ),
        get_codex_json(server, Some("e-aria"), None).await,
        text(
            search::search_project(
                server,
                search::SearchProjectParams {
                    query: "ri".into(),
                    scope: Some("codex".into()),
                    limit: None,
                },
            )
            .await
            .unwrap(),
        ),
        text(
            search_codex_by_tags(
                server,
                SearchCodexByTagsParams {
                    tags: vec!["X".into()],
                },
            )
            .await
            .unwrap(),
        ),
        text(
            find_related_entries(
                server,
                FindRelatedEntriesParams {
                    id: "src".into(),
                    type_filter: Some("character".into()),
                },
            )
            .await
            .unwrap(),
        ),
        text(
            context::get_writing_context(
                server,
                context::GetWritingContextParams {
                    scene_id: "s".into(),
                },
            )
            .await
            .unwrap(),
        ),
    ]
}

fn mark_expected(value: &mut Value, nullable: bool) {
    match value {
        Value::Object(fields) => {
            let mut marked = false;
            for (key, child) in fields.iter_mut() {
                if matches!(key.as_str(), "summary" | "summary_override" | "excerpt")
                    && child == "MARKER"
                {
                    *child = if nullable {
                        Value::Null
                    } else {
                        Value::from("")
                    };
                    marked = true;
                } else {
                    mark_expected(child, nullable);
                }
            }
            if marked {
                fields.insert("summary_unreadable".into(), true.into());
            }
        }
        Value::Array(items) => items
            .iter_mut()
            .for_each(|item| mark_expected(item, nullable)),
        _ => {}
    }
}

#[tokio::test]
async fn unreadable_summary_tool_outputs() {
    let server = world();
    let templates = outputs(&server, Some("MARKER")).await;
    let doc = r#"{"type":"doc","extra":"EXTRA-7Q2-META","content":[{"type":"paragraph","content":[{"type":"text","text":"TEXT-7Q2-TAIL"}]}]}"#;
    let mut failures = Vec::new();
    for (i, text) in outputs(&server, Some(doc)).await.iter().enumerate() {
        let mut expected: Value = serde_json::from_str(&templates[i]).unwrap();
        mark_expected(&mut expected, i < 2);
        if ["TEXT-", "-TAIL", "EXTRA-", "-META"]
            .iter()
            .any(|part| text.contains(part))
            || serde_json::from_str::<Value>(text).unwrap() != expected
        {
            failures.push(i + 1);
        }
    }
    assert!(failures.is_empty(), "summary outputs: {failures:?}");
}

#[tokio::test]
async fn readable_summary_tool_bytes() {
    let server = world();
    let templates = outputs(&server, Some("MARKER")).await;
    let fixture: Value = serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../grimodex-core/tests/fixtures/summary_read_safety.json"
    )))
    .unwrap();
    let literal = summary_doc_from_plain(r#"{"type":"doc"}"#);
    for stored in fixture["cases"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|case| case["readable"] == true)
        .map(|case| case["stored"].as_str())
        .chain([Some(literal.as_str())])
    {
        let plain = summary_plain_opt(stored);
        let trimmed = plain.as_deref().unwrap_or_default().trim();
        for (i, actual) in outputs(&server, stored).await.iter().enumerate() {
            let expected = match i {
                0 | 1 => plain.as_deref(),
                5 => Some(if trimmed.is_empty() { BODY } else { trimmed }),
                _ => Some(plain.as_deref().unwrap_or_default()),
            };
            assert_eq!(
                templates[i].matches("MARKER").count(),
                if i == 1 { 3 } else { 1 },
                "{}",
                templates[i]
            );
            assert_eq!(
                actual,
                &templates[i].replace("\"MARKER\"", &serde_json::to_string(&expected).unwrap()),
                "D{}: {stored:?}",
                i + 1
            );
        }
    }
}
