//! list_snippets, create_snippet tools.

use rmcp::model::CallToolResult;
use rmcp::ErrorData;
use schemars;
use serde::{Deserialize, Serialize};

use crate::db;
use crate::reader_text;
use crate::sanitize;
use crate::server::{internal_err, GrimodexServer};

#[derive(Debug, Deserialize, schemars::JsonSchema)]
pub struct ListSnippetsParams {
    /// Filter by tag name (partial match). Omit to list all snippets.
    pub tag: Option<String>,
    /// Maximum snippets to return (1-100, default: 50).
    pub limit: Option<u32>,
}

#[derive(Debug, Serialize)]
struct SnippetResult {
    id: String,
    title: String,
    content: String,
    tags_cache: Option<String>,
    scene_id: Option<String>,
    usage_count: i64,
    created_at: String,
    updated_at: String,
}

pub async fn list_snippets(
    server: &GrimodexServer,
    params: ListSnippetsParams,
) -> Result<CallToolResult, ErrorData> {
    let limit = params.limit.unwrap_or(50).clamp(1, 100);

    let conn = server.conn.lock().map_err(internal_err)?;

    let project_id = server.project_id();
    let raw = db::list_snippets(&conn, &project_id, params.tag.as_deref(), limit)
        .map_err(internal_err)?;
    let ids = reader_text::mention_ids(raw.iter().map(|s| s.content.as_str()));
    let names = reader_text::load_mention_names(&conn, &project_id, &ids).map_err(internal_err)?;
    drop(conn);

    let results: Vec<SnippetResult> = raw
        .into_iter()
        .map(|s| SnippetResult {
            id: s.id,
            title: s.title,
            content: reader_text::snippet_text(&s.content, &names),
            tags_cache: s.tags_cache,
            scene_id: s.scene_id,
            usage_count: s.usage_count,
            created_at: s.created_at,
            updated_at: s.updated_at,
        })
        .collect();

    let json = serde_json::to_string_pretty(&results).map_err(internal_err)?;
    Ok(CallToolResult::success(vec![
        rmcp::model::ContentBlock::text(json),
    ]))
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
pub struct CreateSnippetParams {
    /// Stable logical request id. Reuse it only when retrying the same write.
    pub request_id: String,
    pub title: String,
    /// Optional plain Markdown body (converted to ProseMirror JSON).
    pub content: Option<String>,
    pub scene_id: Option<String>,
}

#[derive(Debug, Serialize)]
struct CreateSnippetResult {
    id: String,
    title: String,
}

pub async fn create_snippet(
    server: &GrimodexServer,
    params: CreateSnippetParams,
) -> Result<CallToolResult, ErrorData> {
    if server.readonly {
        return Err(ErrorData::invalid_params(
            "Server is running in readonly mode; write tools are disabled",
            None,
        ));
    }
    server.ensure_license_allows_write()?;
    let policy = server.reload_policy()?;
    if !policy.knowledge_write {
        return Err(ErrorData::invalid_params(
            "knowledgeWrite policy is off for this project",
            None,
        ));
    }

    let title = sanitize::sanitize_name(&params.title)
        .map_err(|e| ErrorData::invalid_params(e.to_string(), None))?;
    let content_pm = if let Some(md) = &params.content {
        sanitize::validate_content_size(md)
            .map_err(|e| ErrorData::invalid_params(e.to_string(), None))?;
        sanitize::markdown_to_prosemirror(md)
    } else {
        r#"{"type":"doc","content":[]}"#.to_string()
    };

    let snippet_id = uuid::Uuid::new_v4().to_string();
    let content_text_len = grimodex_core::pm_text::pm_doc_text_len(&content_pm);
    let spans = if content_text_len > 0 {
        vec![grimodex_db::agent_writes::AuthorshipSpanInput {
            from_pos: 0,
            to_pos: content_text_len,
            source: "ai".to_string(),
            model: Some(grimodex_core::writes::LANE_CONTENT_MODEL.to_string()),
            timestamp: None,
            chat_msg_id: None,
            trace_id: None,
        }]
    } else {
        vec![]
    };

    let request_id = params.request_id.trim();
    if request_id.is_empty() {
        return Err(ErrorData::invalid_params(
            "request_id must not be empty",
            None,
        ));
    }
    let write = grimodex_db::agent_writes::agent_snippet_create_with_surface_impl(
        &server.conn,
        grimodex_db::agent_writes::AgentSnippetCreatePayload {
            request_id: Some(request_id.to_string()),
            snippet_id: Some(snippet_id),
            project_id: server.project_id(),
            session_id: server.session_id.clone(),
            title: title.clone(),
            content: Some(content_pm),
            scene_id: params.scene_id,
            source_chat_message_id: None,
            model: None,
            chat_message_id: None,
            trace_id: None,
            authorship_spans: spans,
        },
        "mcp",
    )
    .map_err(internal_err)?;
    let snippet_id = write["entityId"]
        .as_str()
        .ok_or_else(|| internal_err("Snippet writer returned no entityId"))?
        .to_string();

    let result = CreateSnippetResult {
        id: snippet_id,
        title,
    };
    let json = serde_json::to_string_pretty(&result).map_err(internal_err)?;
    Ok(CallToolResult::success(vec![
        rmcp::model::ContentBlock::text(json),
    ]))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::tests::make_simple_db;
    use crate::server::GrimodexServer;
    use crate::tools::{assert_body_authorship, write_result_body};
    use serde_json::json;

    const FULL_POLICY: &str = r#"{"preset":"full","toggles":{"chat":true,"bodyWrite":true,"analysis":true,"structureWrite":true,"knowledgeWrite":true}}"#;

    fn make_writable_server() -> GrimodexServer {
        let conn = make_simple_db();
        conn.execute(
            "INSERT INTO projects (id, title, ai_policy) VALUES ('p1', 'Novel', ?1)",
            [FULL_POLICY],
        )
        .expect("seed MCP project");
        let policy = grimodex_core::policy::load_policy(&conn, "p1")
            .expect("load writable policy")
            .toggles;
        GrimodexServer::new(
            conn,
            "p1".to_string(),
            false,
            false,
            "snippet-mcp-session".to_string(),
            policy,
        )
    }

    #[tokio::test]
    async fn list_snippets_keeps_only_visible_mention_names() {
        use crate::reader_text::tests::{seed_mention_targets, MENTION_DOC};

        let server = make_writable_server();
        {
            let conn = server.conn.lock().unwrap();
            seed_mention_targets(&conn);
            for (id, raw) in [
                ("mixed", MENTION_DOC),
                (
                    "hidden",
                    r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"mention","attrs":{"id":"MARK_HIDDEN","label":"旧名"}}]}]}"#,
                ),
                (
                    "phase",
                    r#"{"type":"doc","content":[null,{"type":"paragraph","content":[{"type":"mention","attrs":{"id":"MARK_PHASE","label":"旧名"}}]}]}"#,
                ),
            ] {
                conn.execute(
                    "INSERT INTO snippets (id, project_id, content) VALUES (?1, 'p1', ?2)",
                    [id, raw],
                )
                .unwrap();
            }
        }
        let result = list_snippets(
            &server,
            ListSnippetsParams {
                tag: None,
                limit: None,
            },
        )
        .await
        .unwrap();
        let rows = write_result_body(result);
        let bodies = ["hidden", "phase", "mixed"].map(|id| {
            let row = rows
                .as_array()
                .unwrap()
                .iter()
                .find(|s| s["id"] == id)
                .unwrap();
            row["content"].as_str().unwrap()
        });
        assert_eq!(bodies, ["", "@子", "前@現在名@子後"]);
    }

    #[tokio::test]
    async fn list_snippets_names_scene_mentions_by_current_title_and_hides_excluded_notes() {
        let server = make_writable_server();
        {
            let conn = server.conn.lock().unwrap();
            conn.execute_batch(
                "INSERT INTO tree_nodes (id, project_id, node_type, context_mode, title) VALUES
                    ('SC1', 'p1', 'scene', NULL, '今の場面'),
                    ('NT1', 'p1', 'note', 'hidden', '秘密のノート');",
            )
            .unwrap();
            conn.execute(
                "INSERT INTO snippets (id, project_id, content) VALUES ('scenes', 'p1', ?1)",
                [r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"mention","attrs":{"id":"SC1","kind":"scene","label":"旧題"}},{"type":"text","text":"・"},{"type":"mention","attrs":{"id":"NT1","kind":"scene","label":"旧ノート"}}]}]}"#],
            )
            .unwrap();
        }
        let result = list_snippets(
            &server,
            ListSnippetsParams {
                tag: None,
                limit: None,
            },
        )
        .await
        .unwrap();
        let rows = write_result_body(result);
        let row = rows
            .as_array()
            .unwrap()
            .iter()
            .find(|s| s["id"] == "scenes")
            .unwrap();
        assert_eq!(row["content"], "@今の場面・");
    }

    #[tokio::test]
    async fn list_snippets_resolves_saved_html_mentions_without_using_span_text() {
        let server = make_writable_server();
        {
            let conn = server.conn.lock().unwrap();
            crate::reader_text::tests::seed_mention_targets(&conn);
            let html = concat!(
                r#"<p>前<span class="mention" data-entry-id="MARK_ID" data-role="mentioned">@旧名</span>"#,
                r#"<span data-type="mention" data-id="MARK_ID" data-label="旧&gt;名">@旧名</span>"#,
                r#"<span class="mention" data-entry-id="MARK_HIDDEN">@非公開</span>"#,
                r#"<span class="mention" data-entry-id="MARK_PHASE">@時期</span>"#,
                r#"<span class="mention" data-entry-id="MARK_FOREIGN">@別作品</span>"#,
                r#"<span class="mention" data-entry-id="MARK_ID" data-kind="scene">@場面</span>"#,
                r#"<span class="mention">@識別子なし</span>後</p>"#,
            );
            conn.execute(
                "INSERT INTO snippets (id, project_id, content) VALUES ('html', 'p1', ?1)",
                [html],
            )
            .unwrap();
        }
        let result = list_snippets(
            &server,
            ListSnippetsParams {
                tag: None,
                limit: None,
            },
        )
        .await
        .unwrap();
        assert_eq!(write_result_body(result)[0]["content"], "前@現在名@現在名@子後");
    }

    #[tokio::test]
    async fn list_snippets_reads_each_body_without_losing_other_rows() {
        use crate::reader_text::tests::{assert_markdown, MARKED_DOC, MARKED_HTML, MARKED_TEXT};

        let server = make_writable_server();
        let rows = [
            ("doc", MARKED_DOC),
            ("broken-tag", "<p>abc</p><p"),
            ("broken-doc", r#"{"type":"doc","content":["#),
            ("surrogate", r#"{"type":"doc","text":"\ud800"}"#),
            ("plain", "hello"),
            ("number", "123"),
            ("boolean", "true"),
            ("object", r#"{"a":1}"#),
            ("html", MARKED_HTML),
        ];
        for (id, raw) in rows {
            server
                .conn
                .lock()
                .unwrap()
                .execute(
                    "INSERT INTO snippets (id, project_id, content) VALUES (?1, 'p1', ?2)",
                    [id, raw],
                )
                .unwrap();
        }
        let result = list_snippets(
            &server,
            ListSnippetsParams {
                tag: None,
                limit: None,
            },
        )
        .await
        .unwrap();
        let result = write_result_body(result);
        let snippets = result.as_array().unwrap();
        assert_eq!(snippets.len(), rows.len());
        for (id, raw) in rows {
            let row = snippets.iter().find(|s| s["id"] == id).unwrap();
            let body = row["content"].as_str().unwrap();
            match id {
                "doc" => assert_markdown(body),
                "html" => assert_eq!(body, MARKED_TEXT),
                _ => assert_eq!(body, raw),
            }
        }
    }

    #[tokio::test]
    async fn create_snippet_is_idempotent_and_appends_the_feed_on_mcp_surface() {
        let server = make_writable_server();
        let request_id = "mcp-snippet-create-1";
        let mut results = Vec::new();
        for _ in 0..2 {
            let response = create_snippet(
                &server,
                CreateSnippetParams {
                    request_id: request_id.to_string(),
                    title: "Clue".to_string(),
                    content: Some("The brass key.\n\n🙂".to_string()),
                    scene_id: None,
                },
            )
            .await
            .expect("create/retry Snippet");
            results.push(write_result_body(response));
        }

        let conn = server.conn.lock().expect("lock MCP database");
        let (id, content): (String, String) = conn
            .query_row("SELECT id, content FROM snippets", [], |row| {
                Ok((row.get(0)?, row.get(1)?))
            })
            .unwrap();
        let expected = json!({"id": id, "title": "Clue"});
        assert_eq!(results, vec![expected.clone(), expected]);
        assert_body_authorship(
            &conn,
            "SELECT from_pos, to_pos, source, model, timestamp, chat_msg_id, trace_id
               FROM authorship_spans WHERE snippet_id = ?1",
            &id,
            &content,
            &["The brass key.", "🙂"],
            16,
        );
        let counts: (i64, i64, i64, i64, String, i64) = conn
            .query_row(
                "SELECT
                    (SELECT COUNT(*) FROM snippets WHERE project_id = 'p1'),
                    (SELECT COUNT(*) FROM undo_journal
                      WHERE project_id = 'p1' AND id = ?1),
                    (SELECT COUNT(*) FROM narrative_change_transactions
                      WHERE project_id = 'p1' AND request_id = ?1
                        AND origin = 'ai-apply'),
                    (SELECT COUNT(*) FROM narrative_change_events event
                      JOIN narrative_change_transactions tx
                        ON tx.project_id = event.project_id
                       AND tx.id = event.transaction_id
                      WHERE tx.request_id = ?1),
                    (SELECT surface FROM undo_journal
                      WHERE project_id = 'p1' AND id = ?1),
                    (SELECT COUNT(*) FROM narrative_field_authority
                      WHERE project_id = 'p1'
                        AND entity_kind = 'snippet'
                        AND entity_id = (SELECT entity_id FROM undo_journal
                                          WHERE project_id = 'p1' AND id = ?1)
                        AND owner_kind = 'ai')",
                [request_id],
                |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                        row.get(5)?,
                    ))
                },
            )
            .expect("query canonical Snippet ledgers");
        assert_eq!(counts, (1, 1, 1, 1, "mcp".to_string(), 3));
    }
}
