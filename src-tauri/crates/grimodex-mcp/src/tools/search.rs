//! search_project tool – FTS5 横断検索.

use rmcp::model::CallToolResult;
use rmcp::ErrorData;
use schemars;
use serde::Deserialize;

use crate::db;
use crate::server::{internal_err, GrimodexServer};

#[derive(Debug, Deserialize, schemars::JsonSchema)]
pub struct SearchProjectParams {
    /// Search query string (max 500 characters, max 3 wildcards '*').
    pub query: String,
    /// Scope to search: "all" (default), "scenes", "codex", "snippets", "chat".
    pub scope: Option<String>,
    /// Maximum number of results per category (1-50, default 20).
    pub limit: Option<u32>,
}

pub async fn search_project(
    server: &GrimodexServer,
    params: SearchProjectParams,
) -> Result<CallToolResult, ErrorData> {
    let scope = params.scope.as_deref().unwrap_or("all");
    let valid_scopes = ["all", "scenes", "codex", "snippets", "chat"];
    if !valid_scopes.contains(&scope) {
        return Err(ErrorData::invalid_params(
            format!(
                "Invalid scope '{}'. Valid values: {}",
                scope,
                valid_scopes.join(", ")
            ),
            None,
        ));
    }

    db::validate_fts_query(&params.query)
        .map_err(|e| ErrorData::invalid_params(e.to_string(), None))?;

    let limit = params.limit.unwrap_or(20).clamp(1, 50);

    let conn = server.conn.lock().map_err(internal_err)?;

    let (results, notice) =
        db::search_fts_with_notice(&conn, &server.project_id(), &params.query, scope, limit)
            .map_err(internal_err)?;

    let json = serde_json::to_string_pretty(&results).map_err(internal_err)?;
    Ok(CallToolResult::success(result_blocks(json, notice)))
}

/// 1 つ目の block は検索の結果の JSON。上限で打ち切った時だけ、2 つ目の block に知らせを入れる。
fn result_blocks(json: String, notice: Option<String>) -> Vec<rmcp::model::ContentBlock> {
    let mut blocks = vec![rmcp::model::ContentBlock::text(json)];
    if let Some(notice) = notice {
        blocks.push(rmcp::model::ContentBlock::text(notice));
    }
    blocks
}

#[cfg(test)]
#[test]
fn result_blocks_add_a_second_block_only_for_a_notice() {
    let plain = result_blocks("[]".to_string(), None);
    assert_eq!(plain.len(), 1);
    assert_eq!(serde_json::to_value(&plain[0]).unwrap()["text"], "[]");
    let noticed = result_blocks("[]".to_string(), Some("Search stopped.".to_string()));
    assert_eq!(noticed.len(), 2);
    assert_eq!(serde_json::to_value(&noticed[0]).unwrap()["text"], "[]");
    assert_eq!(serde_json::to_value(&noticed[1]).unwrap()["text"], "Search stopped.");
}

#[cfg(test)]
#[tokio::test]
async fn search_project_rejects_ui_scopes() {
    let server = GrimodexServer::new(
        rusqlite::Connection::open_in_memory().unwrap(),
        "p".into(),
        false,
        true,
        "search".into(),
        grimodex_core::policy::ParsedAiPolicy::missing().toggles,
    );
    for scope in ["snippets_ui", "all_ui"] {
        let error = search_project(
            &server,
            SearchProjectParams {
                query: "needle".into(),
                scope: Some(scope.into()),
                limit: None,
            },
        )
        .await
        .unwrap_err();
        assert_eq!(error.code, rmcp::model::ErrorCode::INVALID_PARAMS);
        assert!(error.message.contains(scope));
    }
}
