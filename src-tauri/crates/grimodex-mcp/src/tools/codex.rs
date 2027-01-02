//! list_codex_entries, get_codex_entry, create_codex_entry, update_codex_entry tools.

use rmcp::model::CallToolResult;
use rmcp::ErrorData;
use schemars;
use serde::{Deserialize, Serialize};

use crate::convert::{body_to_markdown, prosemirror_to_markdown};
use crate::db::{self, CodexEntryFull, CodexFilter};
use crate::mention_names::MentionNames;
use crate::sanitize;
use crate::server::{internal_err, GrimodexServer};
use crate::tools::snippets::{is_stored_html, snippet_html_text_named};

#[derive(Debug, Deserialize, schemars::JsonSchema)]
pub struct ListCodexParams {
    /// Filter by type slug (e.g. "character", "location", "item", "lore").
    pub type_slug: Option<String>,
    /// Filter by tag name (partial match).
    pub tag: Option<String>,
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
pub struct GetCodexParams {
    /// Codex entry ID. Takes priority over name.
    pub entry_id: Option<String>,
    /// Partial name match. Used when entry_id is not provided.
    pub name: Option<String>,
}

pub async fn list_codex_entries(
    server: &GrimodexServer,
    params: ListCodexParams,
) -> Result<CallToolResult, ErrorData> {
    let conn = server.conn.lock().map_err(internal_err)?;
    let filter = CodexFilter {
        type_slug: params.type_slug,
        tag: params.tag,
    };
    let entries =
        db::list_codex_entries(&conn, &server.project_id(), &filter).map_err(internal_err)?;
    let json = serde_json::to_string_pretty(&entries).map_err(internal_err)?;
    Ok(CallToolResult::success(vec![
        rmcp::model::ContentBlock::text(json),
    ]))
}

pub async fn get_codex_entry(
    server: &GrimodexServer,
    params: GetCodexParams,
) -> Result<CallToolResult, ErrorData> {
    let conn = server.conn.lock().map_err(internal_err)?;

    let entries: Vec<CodexEntryFull> = if let Some(id) = &params.entry_id {
        vec![db::get_codex_entry_full(&conn, &server.project_id(), id).map_err(internal_err)?]
    } else if let Some(name) = &params.name {
        let summaries =
            db::find_codex_by_name(&conn, &server.project_id(), name).map_err(internal_err)?;
        summaries
            .iter()
            .filter_map(|s| db::get_codex_entry_full(&conn, &server.project_id(), &s.id).ok())
            .collect()
    } else {
        return Err(ErrorData::invalid_params(
            "Provide either entry_id or name",
            None,
        ));
    };

    // 言及の今の名前は、この項目の全部の文字列から id を集めて、一度にまとめて引く。
    let names = {
        let mut texts: Vec<&str> = Vec::new();
        for e in &entries {
            texts.push(&e.content);
            if let Some(notes) = &e.notes {
                texts.push(notes);
            }
            for phase in &e.phases {
                if let Some(text) = &phase.content_override {
                    texts.push(text);
                }
            }
            for detail in &e.detail_values {
                if let Some(value) = &detail.value {
                    texts.push(value);
                }
            }
        }
        MentionNames::load(&conn, &server.project_id(), &texts)
    };

    // 本文・注記・フェーズ・詳細値を、AI に渡す平文（Markdown）にする。
    let entries: Vec<serde_json::Value> = entries
        .into_iter()
        .map(|mut e| {
            // 本文の列（本文・注記・フェーズ）は、オブジェクトなら master と同じ変換を通す。
            e.content = codex_body_text(&e.content, &names, body_to_markdown);
            if let Some(notes) = &e.notes {
                e.notes = Some(codex_body_text(notes, &names, prosemirror_to_markdown));
            }
            for phase in &mut e.phases {
                if let Some(text) = &phase.content_override {
                    phase.content_override = Some(codex_body_text(text, &names, body_to_markdown));
                }
            }
            for detail in &mut e.detail_values {
                if let Some(text) = &detail.value {
                    detail.value = Some(codex_value_text(text, &names));
                }
            }
            serde_json::to_value(e).unwrap_or(serde_json::Value::Null)
        })
        .collect();

    let json = serde_json::to_string_pretty(&entries).map_err(internal_err)?;
    Ok(CallToolResult::success(vec![
        rmcp::model::ContentBlock::text(json),
    ]))
}

/// 詳細値を AI に渡す平文にする。doc は「オブジェクトで type が doc」の時だけ Markdown にし、
/// ほかは平文化（保存された HTML）か生のまま返す。
fn codex_value_text(raw: &str, names: &MentionNames) -> String {
    if let Ok(mut v) = serde_json::from_str::<serde_json::Value>(raw) {
        if v.get("type").and_then(serde_json::Value::as_str) == Some("doc") {
            names.resolve_doc(&mut v);
            return body_to_markdown(&v);
        }
    }
    plain_or_raw(raw, names)
}

/// 本文の列（本文・注記・フェーズ）を AI に渡す平文にする。JSON のオブジェクトは、
/// 渡された変換（master と同じ）を通す。それ以外は plain_or_raw と同じ。
fn codex_body_text(
    raw: &str,
    names: &MentionNames,
    to_markdown: fn(&serde_json::Value) -> String,
) -> String {
    if let Ok(mut v) = serde_json::from_str::<serde_json::Value>(raw) {
        if v.is_object() {
            names.resolve_doc(&mut v);
            return to_markdown(&v);
        }
    }
    plain_or_raw(raw, names)
}

/// 保存された HTML は平文にし、末尾の改行を 1 つ落とす。それ以外は生のまま。
fn plain_or_raw(raw: &str, names: &MentionNames) -> String {
    if is_stored_html(raw) {
        let text = snippet_html_text_named(raw, Some(names));
        text.strip_suffix('\n').map(str::to_string).unwrap_or(text)
    } else {
        raw.to_string()
    }
}

// ─── Chat executor parity read tools ─────────────────────────────────────────

#[derive(Debug, Deserialize, schemars::JsonSchema)]
pub struct ListCodexTagsParams {
    /// Filter tags compatible with this Codex entry type (partial match on type_filter).
    #[serde(rename = "type")]
    pub type_filter: Option<String>,
}

pub async fn list_codex_tags(
    server: &GrimodexServer,
    params: ListCodexTagsParams,
) -> Result<CallToolResult, ErrorData> {
    let conn = server.conn.lock().map_err(internal_err)?;
    let tags = db::list_codex_tags(&conn, &server.project_id(), params.type_filter.as_deref())
        .map_err(internal_err)?;
    let json = serde_json::to_string_pretty(&tags).map_err(internal_err)?;
    Ok(CallToolResult::success(vec![
        rmcp::model::ContentBlock::text(json),
    ]))
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
pub struct SearchCodexByTagsParams {
    /// Tag names to match (OR). Empty array returns no results.
    pub tags: Vec<String>,
}

pub async fn search_codex_by_tags(
    server: &GrimodexServer,
    params: SearchCodexByTagsParams,
) -> Result<CallToolResult, ErrorData> {
    let conn = server.conn.lock().map_err(internal_err)?;
    let entries = db::search_codex_by_tags(&conn, &server.project_id(), &params.tags)
        .map_err(internal_err)?;
    let json = serde_json::to_string_pretty(&entries).map_err(internal_err)?;
    Ok(CallToolResult::success(vec![
        rmcp::model::ContentBlock::text(json),
    ]))
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
pub struct FindRelatedEntriesParams {
    /// Source Codex entry ID.
    pub id: String,
    /// Optional Codex type slug filter.
    #[serde(rename = "type")]
    pub type_filter: Option<String>,
}

pub async fn find_related_entries(
    server: &GrimodexServer,
    params: FindRelatedEntriesParams,
) -> Result<CallToolResult, ErrorData> {
    let id = params.id.trim();
    if id.is_empty() {
        let json = serde_json::to_string_pretty(&Vec::<db::RelatedCodexEntry>::new())
            .map_err(internal_err)?;
        return Ok(CallToolResult::success(vec![
            rmcp::model::ContentBlock::text(json),
        ]));
    }
    let conn = server.conn.lock().map_err(internal_err)?;
    let entries = db::find_related_entries(
        &conn,
        &server.project_id(),
        id,
        params.type_filter.as_deref(),
    )
    .map_err(internal_err)?;
    let json = serde_json::to_string_pretty(&entries).map_err(internal_err)?;
    Ok(CallToolResult::success(vec![
        rmcp::model::ContentBlock::text(json),
    ]))
}

// ─── Phase 3: write tools ────────────────────────────────────────────────────

#[derive(Debug, Deserialize, schemars::JsonSchema)]
pub struct CreateCodexEntryParams {
    /// Stable logical request id. Reuse it only when retrying the same write.
    pub request_id: String,
    /// Type slug: "character", "location", "item", "lore", or a custom slug.
    pub type_slug: String,
    /// Entry name (required, max 255 characters).
    pub name: String,
    /// Aliases list (optional, max 50, each max 100 chars).
    pub aliases: Option<Vec<String>>,
    /// Short summary (optional, max 2000 characters).
    pub summary: Option<String>,
    /// Main content as plain Markdown text (optional, max 1 MB).
    pub content: Option<String>,
    /// Tags to assign (will be created if they don't exist).
    pub tags: Option<Vec<String>>,
}

#[derive(Debug, Serialize)]
struct CreateCodexResult {
    id: String,
    version: i64,
    message: String,
}

pub async fn create_codex_entry(
    server: &GrimodexServer,
    params: CreateCodexEntryParams,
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

    let name = sanitize::sanitize_name(&params.name)
        .map_err(|e| ErrorData::invalid_params(e.to_string(), None))?;
    let type_slug = sanitize::sanitize_name(&params.type_slug)
        .map_err(|e| ErrorData::invalid_params(e.to_string(), None))?;

    let aliases_vec = if let Some(a) = &params.aliases {
        sanitize::sanitize_aliases(a).map_err(|e| ErrorData::invalid_params(e.to_string(), None))?
    } else {
        Vec::new()
    };
    let aliases_str = if aliases_vec.is_empty() {
        None
    } else {
        Some(serde_json::to_string(&aliases_vec).map_err(internal_err)?)
    };

    let summary = if let Some(s) = &params.summary {
        let cleaned = sanitize::sanitize_summary(s)
            .map_err(|e| ErrorData::invalid_params(e.to_string(), None))?;
        if cleaned.is_empty() {
            None
        } else {
            Some(cleaned)
        }
    } else {
        None
    };

    let content_pm = if let Some(md) = &params.content {
        sanitize::validate_content_size(md)
            .map_err(|e| ErrorData::invalid_params(e.to_string(), None))?;
        sanitize::markdown_to_prosemirror(md)
    } else {
        r#"{"type":"doc","content":[]}"#.to_string()
    };

    let tags = params.tags;
    let summary_text = summary.as_deref().unwrap_or("");
    let mut spans = Vec::new();
    if !summary_text.is_empty() {
        spans.push(grimodex_db::agent_writes::AuthorshipSpanInput {
            from_pos: 0,
            to_pos: grimodex_core::pm_text::utf16_text_len(summary_text),
            source: "ai".to_string(),
            model: Some(grimodex_core::writes::LANE_SUMMARY_MODEL.to_string()),
            timestamp: None,
            chat_msg_id: None,
            trace_id: None,
        });
    }
    let content_text_len = grimodex_core::pm_text::pm_doc_text_len(&content_pm);
    if content_text_len > 0 {
        spans.push(grimodex_db::agent_writes::AuthorshipSpanInput {
            from_pos: 0,
            to_pos: content_text_len,
            source: "ai".to_string(),
            model: Some(grimodex_core::writes::LANE_CONTENT_MODEL.to_string()),
            timestamp: None,
            chat_msg_id: None,
            trace_id: None,
        });
    }

    let request_id = params.request_id.trim();
    if request_id.is_empty() {
        return Err(ErrorData::invalid_params(
            "request_id must not be empty",
            None,
        ));
    }
    let write = grimodex_db::agent_writes::agent_codex_create_with_tags_impl(
        &server.conn,
        grimodex_db::agent_writes::AgentCodexCreatePayload {
            request_id: Some(request_id.to_string()),
            entry_id: None,
            project_id: server.project_id(),
            session_id: server.session_id.clone(),
            surface: Some("mcp".to_string()),
            type_slug,
            name: name.clone(),
            summary: Some(summary_text.to_string()),
            content: Some(content_pm),
            aliases: aliases_str,
            excluded_aliases: None,
            readings: None,
            tags_cache: None,
            parent_id: None,
            source_chat_message_id: None,
            model: None,
            chat_message_id: None,
            trace_id: None,
            authorship_spans: spans,
        },
        tags.as_deref(),
    )
    .map_err(internal_err)?;
    let new_id = write["entityId"]
        .as_str()
        .ok_or_else(|| internal_err("Codex writer returned no entityId"))?
        .to_string();

    let result = CreateCodexResult {
        id: new_id.clone(),
        version: write["version"]
            .as_i64()
            .ok_or_else(|| internal_err("Codex writer returned no version"))?,
        message: format!("Codex entry '{}' created with id {}", name, new_id),
    };
    let json = serde_json::to_string_pretty(&result).map_err(internal_err)?;
    Ok(CallToolResult::success(vec![
        rmcp::model::ContentBlock::text(json),
    ]))
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
pub struct UpdateCodexEntryParams {
    /// Stable logical request id. Reuse it only when retrying the same write.
    pub request_id: String,
    /// ID of the Codex entry to update (required).
    pub entry_id: String,
    /// Version returned by create/list/detail/the previous update.
    pub base_version: i64,
    /// New name (optional).
    pub name: Option<String>,
    /// New aliases list (optional; replaces existing aliases).
    pub aliases: Option<Vec<String>>,
    /// New summary (optional).
    pub summary: Option<String>,
    /// New content as plain Markdown (optional; replaces existing content).
    pub content: Option<String>,
    /// New tags list (optional; replaces existing tags). Use [] to clear all tags; a non-empty list containing only blank names is rejected.
    pub tags: Option<Vec<String>>,
}

pub async fn update_codex_entry(
    server: &GrimodexServer,
    params: UpdateCodexEntryParams,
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

    let tags = params.tags.as_deref();
    if tags.is_some_and(|tags| !tags.is_empty() && tags.iter().all(|tag| tag.trim().is_empty())) {
        return Err(ErrorData::invalid_params(
            "tags must contain a non-blank name or be [] to clear all tags",
            None,
        ));
    }

    let name = if let Some(n) = &params.name {
        Some(
            sanitize::sanitize_name(n)
                .map_err(|e| ErrorData::invalid_params(e.to_string(), None))?,
        )
    } else {
        None
    };

    let aliases_str = if let Some(a) = &params.aliases {
        let cleaned = sanitize::sanitize_aliases(a)
            .map_err(|e| ErrorData::invalid_params(e.to_string(), None))?;
        Some(serde_json::to_string(&cleaned).map_err(internal_err)?)
    } else {
        None
    };

    let summary = if let Some(s) = &params.summary {
        Some(
            sanitize::sanitize_summary(s)
                .map_err(|e| ErrorData::invalid_params(e.to_string(), None))?,
        )
    } else {
        None
    };

    let project_id = server.project_id();
    let request_id = params.request_id.trim();
    if request_id.is_empty() {
        return Err(ErrorData::invalid_params(
            "request_id must not be empty",
            None,
        ));
    }
    let (content_pm, body_request) = if let Some(md) = &params.content {
        sanitize::validate_content_size(md)
            .map_err(|e| ErrorData::invalid_params(e.to_string(), None))?;
        let current = {
            let conn = server.conn.lock().map_err(internal_err)?;
            db::codex_body_for_update(&conn, &project_id, &params.entry_id).map_err(internal_err)?
        };
        let md = sanitize::strip_control_chars(md);
        use grimodex_db::agent_writes::McpCodexBodyRequest;
        let request = if let Some((content, version)) = current {
            let doc = serde_json::from_str::<serde_json::Value>(&content)
                .ok()
                .filter(|doc| doc["type"] == "doc")
                .unwrap_or_else(|| serde_json::json!({"type":"doc"}));
            McpCodexBodyRequest::Current {
                version,
                edit: grimodex_core::codex_body::edit_body(doc, &md),
            }
        } else {
            McpCodexBodyRequest::Missing
        };
        // 再送の照合と全文置換には、保存済みの節に依存しない元の要求を渡す。
        (
            Some(grimodex_core::codex_body::plain_doc(&md)),
            Some(request),
        )
    } else {
        let conn = server.conn.lock().map_err(internal_err)?;
        if db::codex_entry_is_base_hidden(&conn, &project_id, &params.entry_id)
            .map_err(internal_err)?
        {
            return Err(internal_err("Codex entry not found"));
        }
        (None, None)
    };

    let mut spans = Vec::new();
    let mut lanes: Vec<Option<String>> = Vec::new();
    if let Some(ref s) = summary {
        if !s.is_empty() {
            spans.push(grimodex_db::agent_writes::AuthorshipSpanInput {
                from_pos: 0,
                to_pos: grimodex_core::pm_text::utf16_text_len(s),
                source: "ai".to_string(),
                model: Some(grimodex_core::writes::LANE_SUMMARY_MODEL.to_string()),
                timestamp: None,
                chat_msg_id: None,
                trace_id: None,
            });
            lanes.push(Some("summary".to_string()));
        }
    }
    if let Some(doc) = &content_pm {
        let len = grimodex_core::pm_text::walk_pm_text_len(doc);
        if len > 0 {
            spans.push(grimodex_db::agent_writes::AuthorshipSpanInput {
                from_pos: 0,
                to_pos: len,
                source: "ai".to_string(),
                model: Some(grimodex_core::writes::LANE_CONTENT_MODEL.to_string()),
                timestamp: None,
                chat_msg_id: None,
                trace_id: None,
            });
            lanes.push(Some("content".to_string()));
        }
    }
    let write = grimodex_db::agent_writes::mcp_codex_update_impl(
        &server.conn,
        grimodex_db::agent_writes::AgentCodexUpdatePayload {
            project_id,
            session_id: server.session_id.clone(),
            surface: Some("mcp".to_string()),
            entry_id: params.entry_id.clone(),
            base_version: params.base_version,
            type_slug: None,
            name,
            summary,
            content: content_pm.map(|doc| doc.to_string()),
            timelapse_doc_step_coverage: None,
            aliases: aliases_str,
            excluded_aliases: None,
            readings: None,
            tags_cache: None,
            parent_id: None,
            context_mode: None,
            icon: None,
            children_budget: None,
            notes: None,
            model: None,
            chat_message_id: None,
            trace_id: None,
            authorship_spans: (!spans.is_empty()).then_some(spans),
            authorship_span_lanes: Some(lanes),
        },
        request_id,
        tags,
        body_request,
    )
    .map_err(|error| {
        if error.is::<grimodex_db::agent_writes::CodexUpdateVersionConflict>() {
            ErrorData::internal_error(
                "version conflict; read the item again and retry with its current version",
                None,
            )
        } else {
            internal_err(error)
        }
    })?;

    let json = serde_json::json!({
        "id": params.entry_id,
        "version": write["version"]
            .as_i64()
            .ok_or_else(|| internal_err("Codex writer returned no version"))?,
        "message": "Codex entry updated successfully"
    })
    .to_string();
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

    const FULL_POLICY: &str = r#"{"preset":"full","toggles":{"chat":true,"bodyWrite":true,"analysis":true,"structureWrite":true,"knowledgeWrite":true}}"#;

    /// The shape contract is asserted on the grimodex-core path (which this
    /// tool calls directly); here we gate the tool-layer policy key against
    /// the same parity fixture.
    const CODEX_FIXTURE: &str = include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../src/features/agent-writes/parity/codexCreate.fixture.json"
    ));

    fn make_writable_server() -> GrimodexServer {
        let conn = make_simple_db();
        conn.execute_batch(
            "CREATE TABLE project_settings (
                project_id TEXT NOT NULL,
                key TEXT NOT NULL,
                value TEXT,
                PRIMARY KEY (project_id, key)
            );
            CREATE TABLE state_snapshots (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                project_id TEXT NOT NULL,
                domain TEXT NOT NULL,
                entity_type TEXT,
                entity_id TEXT,
                anchor_sequence INTEGER NOT NULL,
                anchor_timestamp INTEGER NOT NULL,
                payload TEXT NOT NULL,
                encoding TEXT NOT NULL DEFAULT 'json',
                created_at INTEGER NOT NULL
            );",
        )
        .unwrap();
        conn.execute(
            "INSERT INTO projects (id, title, ai_policy) VALUES ('p1', 'Novel', ?1)",
            [FULL_POLICY],
        )
        .unwrap();
        let policy = grimodex_core::policy::load_policy(&conn, "p1")
            .unwrap()
            .toggles;
        GrimodexServer::new(
            conn,
            "p1".to_string(),
            false,
            false,
            "sess-mcp".to_string(),
            policy,
        )
    }

    #[tokio::test]
    async fn attribution_report_counts_ai_summary_written_by_create_codex_entry() {
        let server = make_writable_server();
        create_codex_entry(
            &server,
            CreateCodexEntryParams {
                request_id: "create-with-summary".to_string(),
                type_slug: "character".to_string(),
                name: "Alice".to_string(),
                aliases: None,
                summary: Some("概要テスト".to_string()),
                content: None,
                tags: None,
            },
        )
        .await
        .unwrap();

        let conn = server.conn.lock().unwrap();
        let summary: String = conn
            .query_row("SELECT summary FROM codex_entries", [], |row| row.get(0))
            .unwrap();
        assert!(grimodex_core::summary_document::is_summary_document(
            &summary
        ));
        let counts = grimodex_core::authorship_count::count_json_or_plain(&summary);
        assert_eq!((counts.ai, counts.total()), (5, 5));

        let report = db::get_attribution_report(&conn, "p1", None).unwrap();
        let ai = report.by_source.iter().find(|row| row.source == "ai");
        assert_eq!(ai.map(|r| (r.char_count, r.span_count)), Some((5, 1)));
    }

    #[tokio::test]
    async fn create_codex_entry_is_atomic_and_idempotent_on_mcp_surface() {
        let server = make_writable_server();
        let request_id = "mcp-codex-create-1";
        for _ in 0..2 {
            create_codex_entry(
                &server,
                CreateCodexEntryParams {
                    request_id: request_id.to_string(),
                    type_slug: "character".to_string(),
                    name: "Alice".to_string(),
                    aliases: Some(vec!["Al".to_string()]),
                    summary: Some("Protagonist".to_string()),
                    content: Some("Opening note".to_string()),
                    tags: Some(vec!["lead".to_string()]),
                },
            )
            .await
            .unwrap();
        }
        let conflicting_tags = create_codex_entry(
            &server,
            CreateCodexEntryParams {
                request_id: request_id.to_string(),
                type_slug: "character".to_string(),
                name: "Alice".to_string(),
                aliases: Some(vec!["Al".to_string()]),
                summary: Some("Protagonist".to_string()),
                content: Some("Opening note".to_string()),
                tags: Some(vec!["antagonist".to_string()]),
            },
        )
        .await;
        assert!(
            conflicting_tags.is_err(),
            "request identity must cover structured tag replacement"
        );

        let conn = server.conn.lock().unwrap();
        let (entries, transactions, feed_events, undo_rows): (i64, i64, i64, i64) = conn
            .query_row(
                "SELECT
                    (SELECT COUNT(*) FROM codex_entries WHERE project_id = 'p1' AND name = 'Alice'),
                    (SELECT COUNT(*) FROM narrative_change_transactions
                      WHERE project_id = 'p1' AND request_id = ?1
                        AND origin = 'ai-apply' AND source_domain = 'entry.create'),
                    (SELECT COUNT(*) FROM narrative_change_events WHERE project_id = 'p1'),
                    (SELECT COUNT(*) FROM undo_journal
                      WHERE project_id = 'p1' AND surface = 'mcp')",
                [request_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )
            .unwrap();
        assert_eq!(
            (entries, transactions, feed_events, undo_rows),
            (1, 1, 1, 1)
        );
        let tag: String = conn
            .query_row(
                "SELECT tag.name
                   FROM codex_entry_tags link
                   JOIN codex_tags tag ON tag.id = link.tag_id",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(tag, "lead");
    }

    #[tokio::test]
    async fn update_codex_entry_pinned_does_not_override_author_ownership() {
        let server = make_writable_server();
        assert!(server.event_write_exemption().is_some());
        server.conn.lock().unwrap().execute(
            "INSERT INTO codex_entries (id, project_id, name) VALUES ('author', 'p1', 'Before')",
            [],
        ).unwrap();
        let error = update_codex_entry(
            &server,
            serde_json::from_value(serde_json::json!({
                "request_id": "author-codex-update", "entry_id": "author",
                "base_version": 0, "name": "Denied",
            }))
            .unwrap(),
        )
        .await
        .unwrap_err();
        assert_eq!(error.message, "internal error");
        let name: String = server
            .conn
            .lock()
            .unwrap()
            .query_row(
                "SELECT name FROM codex_entries WHERE id = 'author'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(name, "Before");
    }

    fn codex_update_params(entry_id: &str) -> UpdateCodexEntryParams {
        UpdateCodexEntryParams {
            request_id: format!("mcp-codex-update-{entry_id}"),
            entry_id: entry_id.to_string(),
            base_version: 1,
            name: Some("Updated name".to_string()),
            aliases: None,
            summary: Some("Updated summary".to_string()),
            content: Some("Updated body".to_string()),
            tags: None,
        }
    }

    fn seed_updatable_codex_entry(server: &GrimodexServer, context_mode: &str) {
        let conn = server.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO codex_entries
                 (id, project_id, name, summary, content, context_mode, version)
             VALUES ('entry', 'p1', 'Original name', 'Original summary', ?1, ?2, 1)",
            rusqlite::params![
                sanitize::markdown_to_prosemirror("Original body"),
                context_mode
            ],
        )
        .unwrap();
        conn.execute_batch(
            "INSERT INTO narrative_field_authority
                 (project_id, entity_kind, entity_id, field_path, owner_kind, updated_at)
             VALUES ('p1', 'codex-entry', 'entry', '/name', 'ai', datetime('now')),
                    ('p1', 'codex-entry', 'entry', '/summary', 'ai', datetime('now')),
                    ('p1', 'codex-entry', 'entry', '/content', 'ai', datetime('now'));",
        )
        .unwrap();
    }

    #[tokio::test]
    async fn codex_summary_form_create_and_update_mark_document_strings_as_ai_text() {
        let input = r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"人の印","marks":[{"type":"authorship","attrs":{"source":"human"}}]}]}]}"#;
        for create in [true, false] {
            let server = make_writable_server();
            if create {
                create_codex_entry(
                    &server,
                    CreateCodexEntryParams {
                        request_id: "summary-create".into(),
                        type_slug: "character".into(),
                        name: "Alice".into(),
                        aliases: None,
                        summary: Some(input.into()),
                        content: None,
                        tags: None,
                    },
                )
                .await
                .unwrap();
            } else {
                seed_updatable_codex_entry(&server, "mentioned");
                let mut params = codex_update_params("entry");
                params.summary = Some(input.into());
                update_codex_entry(&server, params).await.unwrap();
            }
            let stored: String = server
                .conn
                .lock()
                .unwrap()
                .query_row("SELECT summary FROM codex_entries", [], |row| row.get(0))
                .unwrap();
            let doc: serde_json::Value = serde_json::from_str(&stored).unwrap();
            let node = &doc["content"][0]["content"][0];
            assert_eq!(node["text"], input);
            let marks = node["marks"].as_array().unwrap();
            assert_eq!(marks.len(), 1);
            assert_eq!(marks[0]["type"], "authorship");
            assert_eq!(marks[0]["attrs"]["source"], "ai");
            assert_eq!(
                grimodex_core::summary_document::summary_plain(&stored),
                input
            );
        }
    }

    #[tokio::test]
    async fn update_codex_entry_after_ui_tag_change_requires_current_version() {
        let server = make_writable_server();
        seed_updatable_codex_entry(&server, "mentioned");
        server
            .conn
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO codex_tags (id, project_id, name) VALUES ('tag', 'p1', 'Lead')",
                [],
            )
            .unwrap();
        grimodex_db::domain_writes::set_entity_tags(
            &server.conn,
            serde_json::from_value(serde_json::json!({
                "projectId": "p1", "requestId": "tags", "sessionId": "ui", "eventUid": "ui-tags",
                "entityKind": "codex", "entityId": "entry", "tagIds": ["tag"],
                "origin": "human", "updatedAt": "2026-01-01T00:00:00Z"
            }))
            .unwrap(),
        )
        .unwrap();

        let error = update_codex_entry(&server, codex_update_params("entry"))
            .await
            .unwrap_err();
        assert_eq!(error.code, rmcp::model::ErrorCode::INTERNAL_ERROR);
        assert_eq!(
            error.message,
            "version conflict; read the item again and retry with its current version"
        );
        assert_eq!(error.data, None);
        let mut retry = codex_update_params("entry");
        retry.base_version = 2;
        update_codex_entry(&server, retry).await.unwrap();
    }

    #[tokio::test]
    async fn update_codex_entry_missing_id_returns_internal_error() {
        let server = make_writable_server();
        let error = update_codex_entry(&server, codex_update_params("missing"))
            .await
            .unwrap_err();
        assert_eq!(error.code, rmcp::model::ErrorCode::INTERNAL_ERROR);
        assert_eq!(error.message, "internal error");
        assert_eq!(error.data, None);
    }

    #[tokio::test]
    async fn update_codex_entry_base_hidden_matches_missing_and_preserves_entry() {
        let server = make_writable_server();
        seed_updatable_codex_entry(&server, "hidden");
        let read_entry = || -> (i64, String, String, String) {
            server
                .conn
                .lock()
                .unwrap()
                .query_row(
                    "SELECT version, name, summary, content FROM codex_entries WHERE id = 'entry'",
                    [],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
                )
                .unwrap()
        };
        let before = read_entry();
        let missing_error = update_codex_entry(&server, codex_update_params("missing"))
            .await
            .unwrap_err();
        let hidden_error = update_codex_entry(&server, codex_update_params("entry"))
            .await
            .unwrap_err();
        assert_eq!(hidden_error.code, missing_error.code);
        assert_eq!(hidden_error.message, missing_error.message);
        assert_eq!(hidden_error.data, missing_error.data);
        assert_eq!(read_entry(), before);
    }

    #[tokio::test]
    async fn update_codex_entry_allows_hidden_phase_with_visible_base() {
        let server = make_writable_server();
        seed_updatable_codex_entry(&server, "mentioned");
        server
            .conn
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO codex_entry_phases (id, entry_id, label, context_mode_override)
                 VALUES ('hidden-phase', 'entry', 'Private phase', 'hidden')",
                [],
            )
            .unwrap();
        update_codex_entry(&server, codex_update_params("entry"))
            .await
            .unwrap();
        let updated: (i64, String) = server
            .conn
            .lock()
            .unwrap()
            .query_row(
                "SELECT version, name FROM codex_entries WHERE id = 'entry'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(updated, (2, "Updated name".to_string()));
    }

    #[tokio::test]
    async fn codex_span_journal_mcp_update_round_trips_through_native_history() {
        use grimodex_db::agent_writes::{agent_undo_journal_impl, AgentUndoJournalPayload};
        use serde_json::json;

        let conn = rusqlite::Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "foreign_keys", true).unwrap();
        let server = GrimodexServer::new(
            conn,
            "p1".to_string(),
            false,
            false,
            "sess-mcp".to_string(),
            grimodex_core::policy::parse_policy_json(FULL_POLICY).toggles,
        );
        server.conn.migrate().unwrap();
        server
            .conn
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO projects (id, title, ai_policy) VALUES ('p1', 'Novel', ?1)",
                [FULL_POLICY],
            )
            .unwrap();
        let created = create_codex_entry(
            &server,
            CreateCodexEntryParams {
                request_id: "mcp-span-create".to_string(),
                type_slug: "character".to_string(),
                name: "Alice".to_string(),
                aliases: None,
                summary: Some("前".to_string()),
                content: Some("前の本文".to_string()),
                tags: None,
            },
        )
        .await
        .unwrap();
        let entry: String = server
            .conn
            .lock()
            .unwrap()
            .query_row(
                "SELECT id FROM codex_entries WHERE project_id = 'p1'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(
            write_result_body(created),
            json!({"id": entry, "version": 1,
                "message": format!("Codex entry 'Alice' created with id {entry}")})
        );
        let body = || -> String {
            server
                .conn
                .lock()
                .unwrap()
                .query_row(
                    "SELECT content FROM codex_entries WHERE id = ?1",
                    [&entry],
                    |row| row.get(0),
                )
                .unwrap()
        };
        let assert_mark = |content: &str, paragraphs: &[&str], expected_len| {
            assert_body_authorship(
                &server.conn.lock().unwrap(),
                "SELECT from_pos, to_pos, source, model, timestamp, chat_msg_id, trace_id
                   FROM authorship_spans WHERE codex_entry_id = ?1 AND model = '__lane_content__'",
                &entry,
                content,
                paragraphs,
                expected_len,
            );
        };
        let spans = || {
            let conn = server.conn.lock().unwrap();
            let mut statement = conn
                .prepare(
                    "SELECT from_pos, to_pos, source, model, chat_msg_id, trace_id
                   FROM authorship_spans WHERE codex_entry_id = ?1
                  ORDER BY from_pos, to_pos, source, model, chat_msg_id, trace_id",
                )
                .unwrap();
            let rows = statement
                .query_map([&entry], |row| {
                    Ok(json!([
                        row.get::<_, i64>(0)?,
                        row.get::<_, i64>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, Option<String>>(3)?,
                        row.get::<_, Option<String>>(4)?,
                        row.get::<_, Option<String>>(5)?,
                    ]))
                })
                .unwrap();
            rows.collect::<rusqlite::Result<Vec<_>>>().unwrap()
        };

        assert_eq!(
            spans(),
            vec![json!([0, 4, "ai", "__lane_content__", null, null])]
        );
        let seed_summary = || {
            server.conn.lock().unwrap().execute(
                "INSERT INTO authorship_spans (id, codex_entry_id, from_pos, to_pos, source, model, timestamp)
                 VALUES ('legacy', ?1, 0, 3, 'ai', '__lane_summary__', '2001-02-03T04:05:06Z')",
                [&entry],
            ).unwrap();
        };
        seed_summary();
        let before = spans();
        let before_body = body();
        assert_eq!(before.len(), 2);
        assert_mark(&before_body, &["前の本文"], 4);
        let updated = update_codex_entry(
            &server,
            UpdateCodexEntryParams {
                request_id: "mcp-span-update".to_string(),
                entry_id: entry.clone(),
                base_version: 1,
                name: None,
                aliases: None,
                summary: Some("𠮷後".to_string()),
                content: Some("# 𠮷\n- 🙂\n\n```\nx\n```".to_string()),
                tags: None,
            },
        )
        .await
        .unwrap();
        assert_eq!(
            write_result_body(updated),
            json!({"id": entry, "version": 2, "message": "Codex entry updated successfully"})
        );
        let after = spans();
        let after_body = body();
        assert_mark(&after_body, &["# 𠮷\n- 🙂", "```\nx\n```"], 18);
        assert_eq!(
            after,
            vec![json!([0, 18, "ai", "__lane_content__", null, null])]
        );
        let journal: String = server.conn.lock().unwrap().query_row(
            "SELECT id FROM undo_journal WHERE entity_id = ?1 AND op_kind = 'update' AND surface = 'mcp'",
            [&entry],
            |row| row.get(0),
        ).unwrap();
        for (direction, expected, expected_body) in
            [("undo", before, before_body), ("redo", after, after_body)]
        {
            let payload: AgentUndoJournalPayload = serde_json::from_value(json!({
                "requestId": format!("mcp-span-{direction}"),
                "projectId": "p1",
                "sessionId": "native-history",
                "journalId": journal,
                "direction": direction,
                "authorityRoute": "history-replay",
                "origin": direction,
                "caller": "undo-redo-command",
                "controls": ["original-transaction", "journal-lineage", "typed-writer",
                    "occ", "change-event", "change-feed"],
            }))
            .unwrap();
            agent_undo_journal_impl(&server.conn, payload).unwrap();
            assert_eq!(spans(), expected, "{direction}");
            assert_eq!(body(), expected_body, "{direction}");
        }

        seed_summary();
        update_codex_entry(
            &server,
            UpdateCodexEntryParams {
                request_id: "mcp-span-clear".to_string(),
                entry_id: entry.clone(),
                base_version: 4,
                name: None,
                aliases: None,
                summary: None,
                content: Some(" \n\n ".to_string()),
                tags: None,
            },
        )
        .await
        .unwrap();
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&body()).unwrap(),
            json!({"type": "doc", "content": []})
        );
        assert_eq!(
            spans(),
            vec![json!([0, 3, "ai", "__lane_summary__", null, null])]
        );
    }

    #[tokio::test]
    async fn update_codex_entry_uses_client_occ_and_deduplicates_retry() {
        let server = make_writable_server();
        create_codex_entry(
            &server,
            CreateCodexEntryParams {
                request_id: "mcp-codex-create-for-update".to_string(),
                type_slug: "character".to_string(),
                name: "Alice".to_string(),
                aliases: None,
                summary: None,
                content: None,
                tags: None,
            },
        )
        .await
        .unwrap();
        let entry_id: String = server
            .conn
            .lock()
            .unwrap()
            .query_row(
                "SELECT id FROM codex_entries WHERE project_id = 'p1'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        let request_id = "mcp-codex-update-1";
        for _ in 0..2 {
            update_codex_entry(
                &server,
                UpdateCodexEntryParams {
                    request_id: request_id.to_string(),
                    entry_id: entry_id.clone(),
                    base_version: 1,
                    name: Some("Alice Updated".to_string()),
                    aliases: None,
                    summary: None,
                    content: Some("Updated body".to_string()),
                    tags: Some(vec!["lead".to_string()]),
                },
            )
            .await
            .unwrap();
        }

        let conn = server.conn.lock().unwrap();
        let (name, content, version, transactions, feed_events): (String, String, i64, i64, i64) =
            conn.query_row(
                "SELECT
                    name,
                    content,
                    version,
                    (SELECT COUNT(*) FROM narrative_change_transactions
                      WHERE project_id = 'p1' AND request_id = ?2),
                    (SELECT COUNT(*) FROM narrative_change_events event
                      JOIN narrative_change_transactions tx
                        ON tx.project_id = event.project_id
                       AND tx.id = event.transaction_id
                      WHERE tx.request_id = ?2)
                   FROM codex_entries
                  WHERE id = ?1",
                rusqlite::params![entry_id, request_id],
                |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                    ))
                },
            )
            .unwrap();
        assert_eq!(name, "Alice Updated");
        assert_body_authorship(
            &conn,
            "SELECT from_pos, to_pos, source, model, timestamp, chat_msg_id, trace_id
               FROM authorship_spans WHERE codex_entry_id = ?1",
            &entry_id,
            &content,
            &["Updated body"],
            12,
        );
        assert_eq!(version, 2);
        assert_eq!((transactions, feed_events), (1, 1));

        let (canonical_tail, snapshot_anchor, snapshot_payload, snapshots): (
            i64,
            i64,
            String,
            i64,
        ) = conn
            .query_row(
                "SELECT
                    (SELECT sequence FROM change_events
                      WHERE project_id = 'p1'
                      ORDER BY sequence DESC LIMIT 1),
                    (SELECT anchor_sequence FROM state_snapshots
                      WHERE project_id = 'p1'
                        AND domain = 'codex'
                        AND entity_type = 'codex_entry'
                        AND entity_id = ?1
                      ORDER BY anchor_sequence DESC, id DESC LIMIT 1),
                    (SELECT payload FROM state_snapshots
                      WHERE project_id = 'p1'
                        AND domain = 'codex'
                        AND entity_type = 'codex_entry'
                        AND entity_id = ?1
                      ORDER BY anchor_sequence DESC, id DESC LIMIT 1),
                    (SELECT COUNT(*) FROM state_snapshots
                      WHERE project_id = 'p1'
                        AND domain = 'codex'
                        AND entity_type = 'codex_entry'
                        AND entity_id = ?1)",
                [&entry_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )
            .unwrap();
        assert_eq!(snapshot_anchor, canonical_tail);
        assert_eq!(snapshot_payload, content);
        assert_eq!(
            snapshots, 1,
            "same-request retry must not duplicate the snapshot"
        );
    }

    #[tokio::test]
    async fn create_codex_entry_respects_fixture_policy_gate() {
        let fixture: serde_json::Value = serde_json::from_str(CODEX_FIXTURE).unwrap();
        let gate = fixture["policyGate"].as_str().unwrap();
        let mut toggles = serde_json::json!({
            "chat": true, "bodyWrite": true, "analysis": true,
            "structureWrite": true, "knowledgeWrite": true,
        });
        toggles[gate] = serde_json::Value::Bool(false);
        let policy_json = serde_json::json!({ "preset": "custom", "toggles": toggles }).to_string();

        let conn = make_simple_db();
        conn.execute(
            "INSERT INTO projects (id, title, ai_policy) VALUES ('p1', 'Novel', ?1)",
            rusqlite::params![policy_json],
        )
        .unwrap();
        let policy = grimodex_core::policy::load_policy(&conn, "p1")
            .unwrap()
            .toggles;
        let server = GrimodexServer::new(
            conn,
            "p1".to_string(),
            false,
            false,
            "sess-mcp".to_string(),
            policy,
        );

        let res = create_codex_entry(
            &server,
            CreateCodexEntryParams {
                request_id: uuid::Uuid::new_v4().to_string(),
                type_slug: "character".to_string(),
                name: "Alice".to_string(),
                aliases: None,
                summary: None,
                content: None,
                tags: None,
            },
        )
        .await;
        assert!(
            res.is_err(),
            "fixture gate '{gate}'=off must block the write"
        );
        let conn = server.conn.lock().unwrap();
        let n: i64 = conn
            .query_row("SELECT COUNT(*) FROM codex_entries", [], |r| r.get(0))
            .unwrap();
        assert_eq!(n, 0);
    }

    fn seed_phase_entry(server: &GrimodexServer) {
        let conn = server.conn.lock().unwrap();
        conn.execute_batch(
            "INSERT INTO codex_entries (id, project_id, name, type, summary)
                 VALUES ('e-aria', 'p1', 'Aria', 'character', 'aria-base-summary');
             INSERT INTO codex_entry_phases
                 (id, entry_id, label, summary_override, content_override,
                  context_mode_override, anchor_node_id, created_at, updated_at)
             VALUES
                 ('ph-ok', 'e-aria', 'visible-phase', NULL, NULL, 'mentioned', NULL,
                  '2024-01-01', '2024-01-01'),
                 ('ph-secret', 'e-aria', 'secret-phase-label', 'secret-phase-summary',
                  'secret-phase-content', 'hidden', 'scene-secret-anchor',
                  '2024-01-02', '2024-01-02'),
                 ('ph-null', 'e-aria', 'null-phase-label', NULL, 'null-phase-content',
                  NULL, NULL, '2024-01-03', '2024-01-03');",
        )
        .unwrap();
    }

    /// get_codex_entry の返す JSON の本文（CallToolResult.content[0].text）。
    async fn get_codex_json(
        server: &GrimodexServer,
        id: Option<&str>,
        name: Option<&str>,
    ) -> String {
        let res = get_codex_entry(
            server,
            GetCodexParams {
                entry_id: id.map(str::to_string),
                name: name.map(str::to_string),
            },
        )
        .await
        .unwrap();
        let v = serde_json::to_value(&res).unwrap();
        v["content"][0]["text"]
            .as_str()
            .expect("text content")
            .to_string()
    }

    mod summary_outputs;

    #[tokio::test]
    async fn get_codex_entry_omits_hidden_phases_and_keeps_null_phases_by_id_and_name() {
        let server = make_writable_server();
        seed_phase_entry(&server);
        let json = get_codex_json(&server, Some("e-aria"), None).await;
        // 項目そのもの（base）は今までどおり見える。
        assert!(json.contains("aria-base-summary"), "{json}");
        // hidden の Phase だけ除き、NULL override の Phase は返す。
        assert!(json.contains("visible-phase"), "{json}");
        assert!(json.contains("null-phase-label"), "{json}");
        assert!(json.contains("null-phase-content"), "{json}");
        for leaked in [
            "secret-phase-label",
            "secret-phase-summary",
            "secret-phase-content",
            "scene-secret-anchor",
        ] {
            assert!(!json.contains(leaked), "{leaked} leaked: {json}");
        }
        let v: serde_json::Value = serde_json::from_str(&json).unwrap();
        let ids: Vec<&str> = v[0]["phases"]
            .as_array()
            .unwrap()
            .iter()
            .map(|p| p["id"].as_str().unwrap())
            .collect();
        assert_eq!(ids, vec!["ph-ok", "ph-null"]);

        let json = get_codex_json(&server, None, Some("Ari")).await;
        let v: serde_json::Value = serde_json::from_str(&json).unwrap();
        let ids: Vec<&str> = v[0]["phases"]
            .as_array()
            .unwrap()
            .iter()
            .map(|p| p["id"].as_str().unwrap())
            .collect();
        assert_eq!(ids, vec!["ph-ok", "ph-null"]);
    }

    #[tokio::test]
    async fn get_codex_entry_with_only_hidden_phase_has_the_same_shape_as_no_phase() {
        let server = make_writable_server();
        {
            let conn = server.conn.lock().unwrap();
            conn.execute_batch(
                "INSERT INTO codex_entries (id, project_id, name, type)
                     VALUES ('e-only-hidden', 'p1', 'OnlyHidden', 'character'),
                            ('e-no-phase', 'p1', 'NoPhase', 'character');
                 INSERT INTO codex_entry_phases (id, entry_id, label, context_mode_override)
                     VALUES ('ph-h', 'e-only-hidden', 'secret-phase-label', 'hidden');",
            )
            .unwrap();
        }
        let hidden: serde_json::Value =
            serde_json::from_str(&get_codex_json(&server, Some("e-only-hidden"), None).await)
                .unwrap();
        let none: serde_json::Value =
            serde_json::from_str(&get_codex_json(&server, Some("e-no-phase"), None).await).unwrap();
        assert_eq!(hidden[0]["phases"], serde_json::json!([]));
        assert_eq!(hidden[0]["phases"], none[0]["phases"]);
        // 外した印の key を足していない（key の集合が同じ）。
        let keys = |v: &serde_json::Value| -> Vec<String> {
            v[0].as_object().unwrap().keys().cloned().collect()
        };
        assert_eq!(keys(&hidden), keys(&none));
    }
}

#[cfg(test)]
mod plain_text_tests {
    use super::*;

    #[test]
    fn codex_value_text_reads_a_doc_as_markdown() {
        let doc = r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"本文"}]}]}"#;
        assert_eq!(codex_value_text(doc, &MentionNames::default()), "本文");
    }

    #[test]
    fn codex_value_text_reads_stored_html_as_plain_text() {
        assert_eq!(codex_value_text("<p>前<b>後</b></p>", &MentionNames::default()), "前後");
    }

    #[test]
    fn codex_value_text_keeps_a_plain_value_as_it_is() {
        for raw in [
            "12345",
            "500",
            "true",
            "null",
            "[1,2]",
            "{\"a\":1}",
            "\"引用\"",
            "ただの文",
        ] {
            assert_eq!(codex_value_text(raw, &MentionNames::default()), raw);
        }
    }
}

#[cfg(test)]
mod plain_text_read_tests {
    use super::*;
    use crate::db::tests::make_simple_db;
    use crate::db::CodexEntryFull;
    use rusqlite::params;

    /// 読み取りの口（get_codex_entry）で、項目を 1 つ読む。
    async fn read_entry(
        content: &str,
        notes: Option<&str>,
        phase: Option<&str>,
        detail: Option<&str>,
    ) -> CodexEntryFull {
        let conn = make_simple_db();
        conn.execute_batch(
            "INSERT INTO projects (id, title) VALUES ('p1', 'Novel');
             INSERT INTO codex_types (id, project_id, slug, label) VALUES ('c', 'p1', 'character', 'Character');
             INSERT INTO codex_entries (id, project_id, name, type, context_mode) VALUES
                ('hid', 'p1', '秘密', 'character', 'hidden'),
                ('vis', 'p1', '太郎', 'character', 'always');",
        )
        .unwrap();
        conn.execute(
            "INSERT INTO codex_entries (id, project_id, name, type, context_mode, content, notes)
             VALUES ('e1', 'p1', '名前', 'character', 'always', ?1, ?2)",
            params![content, notes],
        )
        .unwrap();
        if let Some(value) = detail {
            conn.execute_batch(
                "INSERT INTO codex_detail_definitions (id, project_id, type_slug, name, include_in_context)
                    VALUES ('d1', 'p1', 'character', '師匠', 1);",
            )
            .unwrap();
            conn.execute(
                "INSERT INTO codex_detail_values (id, entry_id, definition_id, value) VALUES ('v1', 'e1', 'd1', ?1)",
                params![value],
            )
            .unwrap();
        }
        if let Some(value) = phase {
            conn.execute(
                "INSERT INTO codex_entry_phases (id, entry_id, content_override) VALUES ('ph1', 'e1', ?1)",
                params![value],
            )
            .unwrap();
        }
        let server = crate::server::GrimodexServer::new(
            conn,
            "p1".to_string(),
            false,
            true,
            "test-plain".to_string(),
            grimodex_core::policy::ParsedAiPolicy::missing().toggles,
        );
        let result = get_codex_entry(
            &server,
            GetCodexParams {
                entry_id: Some("e1".to_string()),
                name: None,
            },
        )
        .await
        .unwrap();
        let mut entries: Vec<CodexEntryFull> =
            serde_json::from_str(&result.content[0].as_text().unwrap().text).unwrap();
        entries.remove(0)
    }

    #[tokio::test]
    async fn an_unwritten_body_placeholder_reads_as_empty() {
        // 本文を書いていない項目は保存値が "{}"。AI には空として届く。
        assert_eq!(read_entry("{}", None, None, None).await.content, "");
    }

    #[tokio::test]
    async fn a_number_body_stays_as_it_is() {
        assert_eq!(read_entry("500", None, None, None).await.content, "500");
    }

    #[tokio::test]
    async fn a_number_note_stays_as_it_is() {
        let entry = read_entry("{}", Some("500"), None, None).await;
        assert_eq!(entry.notes.as_deref(), Some("500"));
    }

    #[tokio::test]
    async fn a_phase_document_reads_as_markdown() {
        let doc = r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"本文"}]}]}"#;
        let entry = read_entry("{}", None, Some(doc), None).await;
        assert_eq!(entry.phases[0].content_override.as_deref(), Some("本文"));
    }

    #[tokio::test]
    async fn document_mentions_read_as_current_names_in_every_body_column() {
        let doc = r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"前"},{"type":"mention","attrs":{"id":"vis","label":"旧名"}},{"type":"mention","attrs":{"id":"hid","label":"秘密"}},{"type":"text","text":"後"}]}]}"#;
        let entry = read_entry(doc, Some(doc), Some(doc), Some(doc)).await;
        assert_eq!(entry.content, "前@太郎後");
        assert_eq!(entry.notes.as_deref(), Some("前@太郎後"));
        assert_eq!(
            entry.phases[0].content_override.as_deref(),
            Some("前@太郎後")
        );
        assert_eq!(entry.detail_values[0].value.as_deref(), Some("前@太郎後"));
    }

    #[tokio::test]
    async fn a_detail_html_reads_as_plain_text_without_a_hidden_name() {
        // 非表示の項目への言及の名前は、詳細値の平文に出ない。
        let html = r#"<p>師匠：<span class="mention" data-type="mention" data-id="hid" data-label="秘密">@秘密</span>、<span class="mention" data-type="mention" data-id="vis" data-label="旧名">@旧名</span></p>"#;
        let entry = read_entry("{}", None, None, Some(html)).await;
        let value = entry.detail_values[0].value.clone().unwrap();
        assert_eq!(value, "師匠：、@太郎");
    }

    #[tokio::test]
    async fn an_unwritten_phase_placeholder_reads_as_empty() {
        let entry = read_entry("{}", None, Some("{}"), None).await;
        assert_eq!(entry.phases[0].content_override.as_deref(), Some(""));
    }
}
