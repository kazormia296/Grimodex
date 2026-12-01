//! list_chat_sessions, read_chat_history tools.

use rmcp::model::CallToolResult;
use rmcp::ErrorData;
use schemars;
use serde::Deserialize;

use crate::db;
use crate::server::{internal_err, GrimodexServer};

#[derive(Debug, Deserialize, schemars::JsonSchema)]
pub struct ListChatSessionsParams {
    /// Filter by scene/node ID (optional). Omit to list all sessions.
    pub node_id: Option<String>,
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
pub struct ReadChatHistoryParams {
    /// Chat session ID (required).
    pub session_id: String,
    /// Return only anchor messages: all user messages + AI with Tier-2 signals.
    pub anchors_only: Option<bool>,
    /// Deprecated: use `anchors_only`. When true, maps to `anchors_only=true`.
    pub starred_only: Option<bool>,
    /// Maximum messages to return (1-200, default: 100). Returns the most
    /// recent N messages in chronological order.
    pub limit: Option<u32>,
}

pub async fn list_chat_sessions(
    server: &GrimodexServer,
    params: ListChatSessionsParams,
) -> Result<CallToolResult, ErrorData> {
    let conn = server.conn.lock().map_err(internal_err)?;

    let sessions = db::list_chat_sessions(&conn, &server.project_id(), params.node_id.as_deref())
        .map_err(internal_err)?;

    let json = serde_json::to_string_pretty(&sessions).map_err(internal_err)?;
    Ok(CallToolResult::success(vec![
        rmcp::model::ContentBlock::text(json),
    ]))
}

pub async fn read_chat_history(
    server: &GrimodexServer,
    params: ReadChatHistoryParams,
) -> Result<CallToolResult, ErrorData> {
    let mut anchors_only = params.anchors_only.unwrap_or(false);
    if params.starred_only.unwrap_or(false) {
        eprintln!("read_chat_history: starred_only is deprecated; use anchors_only instead");
        anchors_only = true;
    }
    let limit = params.limit.unwrap_or(100).clamp(1, 200);

    let conn = server.conn.lock().map_err(internal_err)?;

    let messages = db::get_chat_messages(
        &conn,
        &server.project_id(),
        &params.session_id,
        anchors_only,
        limit,
    )
    .map_err(internal_err)?;

    let json = serde_json::to_string_pretty(&messages).map_err(internal_err)?;
    Ok(CallToolResult::success(vec![
        rmcp::model::ContentBlock::text(json),
    ]))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tools::search::{search_project, SearchProjectParams};
    use rusqlite::Connection;
    use serde_json::Value;

    async fn read_chat_views(server: &GrimodexServer) -> [Value; 3] {
        let sessions = list_chat_sessions(server, ListChatSessionsParams { node_id: None })
            .await
            .expect("read chat session list");
        let history = |anchors_only| {
            read_chat_history(
                server,
                ReadChatHistoryParams {
                    session_id: "chat".to_string(),
                    anchors_only: Some(anchors_only),
                    starred_only: None,
                    limit: None,
                },
            )
        };
        let transcript = history(false).await.expect("read full chat history");
        let anchors = history(true).await.expect("read anchor chat history");

        [sessions, transcript, anchors]
            .map(|result| serde_json::to_value(result).expect("serialize tool result"))
    }

    fn text_payload(result: &Value) -> Value {
        let text = result["content"][0]["text"].as_str().expect("text result");
        serde_json::from_str(text).expect("parse tool result")
    }

    async fn search_chat_views(server: &GrimodexServer) -> Vec<Value> {
        let visible = serde_json::json!([{
            "id": "question", "source_type": "chat",
            "title": "Visible conversation", "excerpt": "Visible question"
        }]);
        let empty = serde_json::json!([]);
        let mut responses = Vec::new();
        for scope in [None, Some("chat")] {
            // The short queries use LIKE. The longer queries use the trigram index.
            for (query, expected) in [
                ("question", &visible),
                ("qu", &visible),
                ("Synthetic", &empty),
                ("Sy", &empty),
            ] {
                let result = search_project(
                    server,
                    SearchProjectParams {
                        query: query.into(),
                        scope: scope.map(str::to_owned),
                        limit: None,
                    },
                )
                .await
                .expect("search project");
                let response = serde_json::to_value(result).expect("serialize search result");
                assert_eq!(&text_payload(&response), expected, "{scope:?}: {query}");
                responses.push(response);
            }
        }
        responses
    }

    #[tokio::test]
    async fn chat_history_and_project_search_keep_mastra_memory_out_of_responses() {
        let server = GrimodexServer::new(
            Connection::open_in_memory().expect("open fixture database"),
            "novel".to_string(),
            false,
            true,
            "mcp-fixture".to_string(),
            grimodex_core::policy::ParsedAiPolicy::missing().toggles,
        );
        server.conn.migrate().expect("migrate production schema");
        server
            .conn
            .with_conn(|conn| {
                conn.execute_batch(
                    "INSERT INTO projects (id, title) VALUES ('novel', 'Sample novel');
                     INSERT INTO chat_sessions (id, project_id, title)
                       VALUES ('chat', 'novel', 'Visible conversation');
                     INSERT INTO chat_messages (id, session_id, role, content, created_at) VALUES
                       ('question', 'chat', 'user', 'Visible question', '2026-11-30T00:00:00Z'),
                       ('answer', 'chat', 'assistant', 'Visible answer', '2026-11-30T00:00:01Z');",
                )?;
                Ok(())
            })
            .expect("seed visible conversation");
        let before = read_chat_views(&server).await;
        let search_before = search_chat_views(&server).await;
        let [sessions, transcript, anchors] = before.each_ref().map(text_payload);
        assert_eq!(sessions[0]["title"], "Visible conversation");
        assert_eq!(transcript[0]["content"], "Visible question");
        assert_eq!(transcript[1]["content"], "Visible answer");
        assert_eq!(anchors, serde_json::json!([transcript[0]]));

        server
            .conn
            .with_conn(|conn| {
                conn.execute_batch(
                    "INSERT INTO mastra_resources (id, project_id, working_memory)
                       VALUES ('novel', 'novel', 'Synthetic private writing preferences');
                     INSERT INTO mastra_observational_memory
                       (id, scope, thread_id, resource_id, created_at, updated_at,
                        origin_type, generation_count, active_observations)
                       VALUES ('observation', 'thread', 'chat', 'novel',
                         '2026-11-30T00:00:01Z', '2026-11-30T00:00:01Z',
                         'initial', 0, 'Synthetic private observations');
                     INSERT INTO mastra_memory_vector_indexes (index_name, dimension)
                       VALUES ('novel:memory', 1);
                     INSERT INTO mastra_memory_vectors (index_name, id, vector, metadata_json, message_id)
                       VALUES ('novel:memory', 'embedding', X'0000803f',
                         '{\"message_id\":\"question\",\"thread_id\":\"chat\",\"resource_id\":\"novel\",
                           \"role\":\"user\",\"content\":\"Synthetic private embedding content\",
                           \"created_at\":\"2026-11-30T00:00:00Z\"}', 'question');",
                )?;
                Ok(())
            })
            .expect("seed memory attached to the same conversation and project");

        assert_eq!(read_chat_views(&server).await, before);
        assert_eq!(search_chat_views(&server).await, search_before);
    }
}
