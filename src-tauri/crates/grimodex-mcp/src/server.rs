//! GrimodexServer – rmcp ServerHandler implementation.

use std::path::PathBuf;
use std::sync::Mutex;

use grimodex_db::agent_writes::EventWriteExemption;
use rmcp::handler::server::wrapper::Parameters;
use rmcp::model::{
    CallToolRequestParams, CallToolResponse, CallToolResult, ServerCapabilities, ServerConfig,
};
use rmcp::service::RequestContext;
use rmcp::{tool, tool_handler, tool_router, ErrorData};
use rusqlite::Connection;

use crate::profile_gate::{self, AdmissionDenied, ProfilePaths};
use crate::reply_lease::ReplySlot;
use crate::tools;

pub(crate) mod thin_server;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ToolAccess {
    Read,
    Write,
}

/// Access classification used to apply policy checks at dispatch.
/// This is not an allow-list.
const PROFILE_TOOL_LEDGER: &[(&str, ToolAccess)] = &[
    ("list_projects", ToolAccess::Read),
    // Read only; project switching is available with --all-projects.
    ("select_project", ToolAccess::Read),
    ("get_project", ToolAccess::Read),
    ("get_project_stats", ToolAccess::Read),
    ("list_tree", ToolAccess::Read),
    ("read_scene", ToolAccess::Read),
    ("read_scenes_batch", ToolAccess::Read),
    ("list_codex_entries", ToolAccess::Read),
    ("get_codex_entry", ToolAccess::Read),
    ("list_codex_tags", ToolAccess::Read),
    ("find_related_entries", ToolAccess::Read),
    ("search_codex_by_tags", ToolAccess::Read),
    ("get_chapter_summaries", ToolAccess::Read),
    ("list_open_foreshadows", ToolAccess::Read),
    ("get_foreshadow_detail", ToolAccess::Read),
    ("create_foreshadow", ToolAccess::Write),
    ("update_foreshadow", ToolAccess::Write),
    ("get_scene_timeline_neighbors", ToolAccess::Read),
    ("search_project", ToolAccess::Read),
    ("list_chat_sessions", ToolAccess::Read),
    ("read_chat_history", ToolAccess::Read),
    ("list_snippets", ToolAccess::Read),
    ("create_snippet", ToolAccess::Write),
    ("get_attribution_report", ToolAccess::Read),
    ("create_codex_entry", ToolAccess::Write),
    ("update_codex_entry", ToolAccess::Write),
    ("get_writing_context", ToolAccess::Read),
    ("propose_scene_body", ToolAccess::Write),
    ("list_events", ToolAccess::Read),
    ("get_event_detail", ToolAccess::Read),
    ("get_character_timeline", ToolAccess::Read),
    ("get_chronicle_state", ToolAccess::Read),
    ("create_event", ToolAccess::Write),
    ("update_event", ToolAccess::Write),
    ("delete_event", ToolAccess::Write),
    ("stamp_scene_event", ToolAccess::Write),
    ("unstamp_scene_event", ToolAccess::Write),
    ("set_event_participants", ToolAccess::Write),
    ("add_event_relation", ToolAccess::Write),
    ("remove_event_relation", ToolAccess::Write),
];

pub(crate) const D2A_EGRESS_DENIED_MARKER: &str = "D2A_EGRESS_DENIED:";

/// Map an internal error to a generic MCP error, logging the full detail to the
/// server log (stderr + file) instead of returning it to the client.
///
/// rusqlite/anyhow `Display` can carry SQL fragments, column/table names, schema
/// details, and (for DB-open errors) absolute paths. Returning `e.to_string()`
/// over the JSON-RPC wire let a (semi-)trusted but possibly prompt-injected MCP
/// client map the internal schema / file layout for reconnaissance. The full
/// error stays available to the operator via the log; the client only learns
/// that an internal error occurred.
pub(crate) fn internal_err(e: impl std::fmt::Display) -> ErrorData {
    tracing::error!("grimodex-mcp internal error: {e}");
    if crate::dev_entry_enabled() {
        // 仮の文
        crate::write_fixed_stderr_line("grimodex-mcp: internal error");
    }
    ErrorData::internal_error("internal error".to_string(), None)
}

pub(crate) const INVALID_POLICY_WRITE_DENIAL: &str =
    "AI policy is invalid; write tools are disabled";
pub(crate) const PROJECT_UNAVAILABLE_WRITE_DENIAL: &str =
    "Project is unavailable; write tools are disabled";
pub(crate) const AI_POLICY_OFF_DENIAL: &str = "knowledgeWrite policy is off for this project";

pub struct GrimodexServer {
    pub conn: grimodex_db::Database,
    /// The project all tools currently scope to. Mutable so `--all-projects`
    /// mode can switch it via `select_project`. In pinned mode (the default)
    /// it never changes — `select_project` is rejected — so the per-connection
    /// least-privilege scope (XPROJ defense) is preserved.
    current_project: Mutex<String>,
    /// When true, `select_project` is allowed and `list_projects` enumerates
    /// the whole DB. Opt-in via `--all-projects` for local/trusted clients;
    /// widens the connection to every project in the workspace.
    pub all_projects: bool,
    pub readonly: bool,
    event_write_exemption: Option<EventWriteExemption<'static>>,
    pub session_id: String,
    /// Resolved once at startup by the trusted launcher. The file contents are
    /// re-read for every write so activation changes apply without restart.
    license_file_path: Option<PathBuf>,
    profile_paths: Option<ProfilePaths>,
    /// Startup snapshot only; mutating tools call `reload_policy()`.
    #[allow(dead_code)]
    pub policy: grimodex_core::policy::AiPolicyToggles,
}

impl GrimodexServer {
    pub(crate) fn server_config() -> ServerConfig {
        ServerConfig::new(ServerCapabilities::builder().enable_tools().build())
    }

    #[cfg(test)]
    pub fn new(
        conn: Connection,
        project_id: String,
        all_projects: bool,
        readonly: bool,
        session_id: String,
        policy: grimodex_core::policy::AiPolicyToggles,
    ) -> Self {
        Self::new_with_license_file(
            conn,
            project_id,
            all_projects,
            readonly,
            session_id,
            policy,
            None,
        )
    }

    pub fn new_with_license_file(
        conn: Connection,
        project_id: String,
        all_projects: bool,
        readonly: bool,
        session_id: String,
        policy: grimodex_core::policy::AiPolicyToggles,
        license_file_path: Option<PathBuf>,
    ) -> Self {
        // License and knowledgeWrite are checked at call time.
        let event_write_exemption =
            (!all_projects && !readonly).then(|| EventWriteExemption::McpNoApproval {
                project_id: project_id.clone(),
            });
        Self {
            conn: grimodex_db::Database::from_connection(conn),
            current_project: Mutex::new(project_id),
            all_projects,
            readonly,
            event_write_exemption,
            session_id,
            policy,
            license_file_path,
            profile_paths: None,
        }
    }

    pub(crate) fn with_profile_paths(mut self, paths: Option<ProfilePaths>) -> Self {
        self.profile_paths = paths;
        self
    }

    pub(crate) fn event_write_exemption(&self) -> Option<&EventWriteExemption<'static>> {
        self.event_write_exemption.as_ref()
    }

    /// The project id all tools currently scope to. Single source of truth —
    /// every tool reads this instead of a fixed field, so a `select_project`
    /// switch (all-projects mode) is picked up everywhere, and the scoping in
    /// `db.rs` stays exactly as hardened. Recovers a poisoned lock rather than
    /// panicking (`unwrap()` is banned).
    pub fn project_id(&self) -> String {
        self.current_project
            .lock()
            .map(|g| g.clone())
            .unwrap_or_else(|poison| poison.into_inner().clone())
    }

    /// Switch the current project (all-projects mode only — callers must gate).
    pub fn set_current_project(&self, project_id: String) {
        match self.current_project.lock() {
            Ok(mut g) => *g = project_id,
            Err(poison) => *poison.into_inner() = project_id,
        }
    }

    /// Deny project-scoped reads when every AI policy axis is disabled.
    /// Missing and invalid policies retain their established read behavior.
    pub(crate) fn ensure_read_policy(&self, project_id: &str) -> Result<(), ErrorData> {
        let conn = self.conn.lock().map_err(internal_err)?;
        let policy = match grimodex_core::policy::load_policy(&conn, project_id) {
            Ok(policy) => policy,
            Err(grimodex_core::policy::PolicyLoadError::ProjectNotFound) => return Ok(()),
            Err(error) => return Err(internal_err(error)),
        };
        let toggles = policy.toggles;
        if policy.state == grimodex_core::policy::AiPolicyState::Valid
            && !toggles.chat
            && !toggles.body_write
            && !toggles.analysis
            && !toggles.structure_write
            && !toggles.knowledge_write
        {
            return Err(ErrorData::invalid_params(AI_POLICY_OFF_DENIAL, None));
        }
        Ok(())
    }

    /// Reload policy from DB on each mutating tool call (in-app toggles take
    /// effect). Reads the *current* project so write-gating follows
    /// `select_project` in all-projects mode (not the startup project).
    pub fn reload_policy(&self) -> Result<grimodex_core::policy::AiPolicyToggles, ErrorData> {
        let conn = self.conn.lock().map_err(internal_err)?;
        let policy = match grimodex_core::policy::load_policy(&conn, &self.project_id()) {
            Ok(policy) => policy,
            Err(grimodex_core::policy::PolicyLoadError::ProjectNotFound) => {
                return Err(ErrorData::invalid_params(
                    PROJECT_UNAVAILABLE_WRITE_DENIAL,
                    None,
                ));
            }
            Err(error) => return Err(internal_err(error)),
        };
        if policy.state == grimodex_core::policy::AiPolicyState::Invalid {
            return Err(ErrorData::invalid_params(INVALID_POLICY_WRITE_DENIAL, None));
        }
        Ok(policy.toggles)
    }

    /// ライセンスゲート (ライセンス認証設計書 §6)。write 系ツールは制限状態
    /// (trial_expired / license_stale / revoked) で拒否する。read 系ツールは
    /// 常時許可 (Phase 2 決定)。呼び出しごとに license.json を読み直す —
    /// アプリ側での再アクティベートを MCP の再起動なしで反映するため
    /// (`reload_policy` と同じ思想。write 呼び出しは低頻度なので I/O は許容)。
    ///
    /// licensing feature 無効ビルド (無償版・開発版) では常に許可。fail-soft:
    /// license.json の欠損・破損・パス解決不能は許可側に倒す (read 側が
    /// default = 試用初期状態を返すため)。
    pub fn ensure_license_allows_write(&self) -> Result<(), ErrorData> {
        if !cfg!(feature = "licensing") {
            return Ok(());
        }
        let now = chrono::Utc::now();
        let today = chrono::Local::now().format("%Y-%m-%d").to_string();
        if !crate::license_gate::license_allows_write(
            self.license_file_path.as_deref(),
            now,
            &today,
        ) {
            return Err(ErrorData::invalid_params(
                "License is not active (trial expired, validation stale, or revoked); \
                 write tools are disabled. Read tools remain available.",
                None,
            ));
        }
        Ok(())
    }
}

#[tool_router]
impl GrimodexServer {
    /// List projects in the workspace. In pinned mode returns only the bound project.
    #[tool(
        description = "List projects in this workspace (id, title). In the default pinned mode only the single bound project is returned; with --all-projects every project is listed. Use select_project to switch the active project."
    )]
    async fn list_projects(&self) -> Result<CallToolResult, ErrorData> {
        tools::project::list_projects(self).await
    }

    /// Switch the active project (requires --all-projects). Rejected in pinned mode.
    #[tool(
        description = "Switch the active project that subsequent tools scope to. Requires the server to be started with --all-projects; otherwise rejected (the connection is pinned to one project). The project_id must exist in this workspace."
    )]
    async fn select_project(
        &self,
        params: Parameters<tools::project::SelectProjectParams>,
    ) -> Result<CallToolResult, ErrorData> {
        tools::project::select_project(self, params.0).await
    }

    /// Get basic project information (title, genre, language, etc.)
    #[tool(description = "Get basic project information (title, genre, language, etc.)")]
    async fn get_project(&self) -> Result<CallToolResult, ErrorData> {
        tools::project::get_project(self).await
    }

    /// Get project statistics: scene/folder counts, status distribution, Codex entry counts by type.
    #[tool(
        description = "Get project statistics: scene/folder counts, status distribution, Codex entry counts by type"
    )]
    async fn get_project_stats(&self) -> Result<CallToolResult, ErrorData> {
        tools::project::get_project_stats(self).await
    }

    /// List the project tree (scenes and folders). Optionally filter by node_type or status.
    #[tool(
        description = "List the project tree (scenes and folders). Optionally filter by node_type ('scene'|'folder') or status."
    )]
    async fn list_tree(
        &self,
        params: Parameters<tools::tree::ListTreeParams>,
    ) -> Result<CallToolResult, ErrorData> {
        tools::tree::list_tree(self, params.0).await
    }

    /// Read a scene by ID or title (partial match). Returns metadata and Markdown content.
    #[tool(
        description = "Read a scene by ID or title (partial match). Returns metadata and Markdown content."
    )]
    async fn read_scene(
        &self,
        params: Parameters<tools::scene::ReadSceneParams>,
    ) -> Result<CallToolResult, ErrorData> {
        tools::scene::read_scene(self, params.0).await
    }

    /// Read multiple scenes. Specify scene_ids list, or filter by parent_id / status. Max 50 scenes.
    #[tool(
        description = "Read multiple scenes. Specify scene_ids list, or filter by parent_id / status. Max 50 scenes."
    )]
    async fn read_scenes_batch(
        &self,
        params: Parameters<tools::scene::ReadScenesBatchParams>,
    ) -> Result<CallToolResult, ErrorData> {
        tools::scene::read_scenes_batch(self, params.0).await
    }

    /// List Codex entries. Filter by type slug (e.g. 'character', 'location') or tag name.
    #[tool(
        description = "List Codex entries. Filter by type slug (e.g. 'character', 'location') or tag name."
    )]
    async fn list_codex_entries(
        &self,
        params: Parameters<tools::codex::ListCodexParams>,
    ) -> Result<CallToolResult, ErrorData> {
        tools::codex::list_codex_entries(self, params.0).await
    }

    /// Get a full Codex entry by ID or name (partial match). Returns all details including phases, tags, and detail values.
    #[tool(
        description = "Get a full Codex entry by ID or name (partial match). Returns all details including phases, tags, and detail values."
    )]
    async fn get_codex_entry(
        &self,
        params: Parameters<tools::codex::GetCodexParams>,
    ) -> Result<CallToolResult, ErrorData> {
        tools::codex::get_codex_entry(self, params.0).await
    }

    /// List Codex tags with usage counts. Optionally filter by compatible entry type.
    #[tool(
        description = "List Codex tags with usage counts. Optionally filter by compatible entry type (type_filter partial match)."
    )]
    async fn list_codex_tags(
        &self,
        params: Parameters<tools::codex::ListCodexTagsParams>,
    ) -> Result<CallToolResult, ErrorData> {
        tools::codex::list_codex_tags(self, params.0).await
    }

    /// Find Codex entries whose name/summary/aliases/tags match a source entry's name or aliases.
    #[tool(
        description = "Find Codex entries related to a source entry (name + aliases matched against other entries' name, summary, aliases, tags_cache). Optional type filter."
    )]
    async fn find_related_entries(
        &self,
        params: Parameters<tools::codex::FindRelatedEntriesParams>,
    ) -> Result<CallToolResult, ErrorData> {
        tools::codex::find_related_entries(self, params.0).await
    }

    /// Search Codex entries that have any of the given tags (OR match).
    #[tool(
        description = "Search Codex entries tagged with any of the given tag names (OR). Returns id, name, type, summary."
    )]
    async fn search_codex_by_tags(
        &self,
        params: Parameters<tools::codex::SearchCodexByTagsParams>,
    ) -> Result<CallToolResult, ErrorData> {
        tools::codex::search_codex_by_tags(self, params.0).await
    }

    /// Get folder-grouped scene synopses (folders treated as chapters).
    #[tool(
        description = "Get all folder (chapter) groupings with child scene synopses. Scenes without synopsis are omitted."
    )]
    async fn get_chapter_summaries(&self) -> Result<CallToolResult, ErrorData> {
        tools::tree::get_chapter_summaries(self).await
    }

    /// List unresolved foreshadowing items regardless of secret status. Optionally include settled items.
    #[tool(
        description = "List unresolved foreshadowing items regardless of secret status: id, title, intent, loadBearing, setupCount, version, and derivedLabel. Pass include_settled=true to also include payoff-confirmed items after the unresolved ones, each marked settled: true; abandoned items are always excluded. Omitted or false returns unresolved items only. Pass version unchanged as base_version to update_foreshadow. Unresolved items are sorted by loadBearing priority then updatedAt, followed by settled items."
    )]
    async fn list_open_foreshadows(
        &self,
        params: Parameters<tools::foreshadow::ListOpenForeshadowsParams>,
    ) -> Result<CallToolResult, ErrorData> {
        tools::foreshadow::list_open_foreshadows(self, params.0).await
    }

    /// Get full detail for a single foreshadowing item including setups and payoff scene.
    #[tool(
        description = "Get foreshadow detail: title, intent, notes, loadBearing, payoff state, payoff scene, setup list with scene titles, and version. Pass version unchanged as base_version to update_foreshadow."
    )]
    async fn get_foreshadow_detail(
        &self,
        params: Parameters<tools::foreshadow::GetForeshadowDetailParams>,
    ) -> Result<CallToolResult, ErrorData> {
        tools::foreshadow::get_foreshadow_detail(self, params.0).await
    }

    /// Create a visible foreshadowing item. The retired `secret` input is omitted from the schema; `true` is rejected, while `false` or omission stores `false`.
    #[tool(
        description = "Create a new visible foreshadowing (plant/payoff) item: title, optional intent, notes, and load_bearing ('critical'|'supporting'|'optional'). The retired secret input is omitted from the schema; if supplied, true is rejected and false is accepted as false. Returns the initial version for the next update. Disabled in readonly mode."
    )]
    async fn create_foreshadow(
        &self,
        params: Parameters<tools::foreshadow::CreateForeshadowParams>,
    ) -> Result<CallToolResult, ErrorData> {
        tools::foreshadow::create_foreshadow(self, params.0).await
    }

    /// Update fields of an existing foreshadowing item. The retired `secret` input is omitted from the schema and any supplied value is rejected.
    #[tool(
        description = "Update an existing foreshadowing item (title, intent, notes, load_bearing, payoff_confirmed, abandoned). The retired secret input is omitted from the schema; if supplied, true or false is rejected. base_version is required and must equal the version returned by create/list/detail/the previous update; stale versions fail without mutation. Returns the incremented version. Scoped to the active project. Disabled in readonly mode."
    )]
    async fn update_foreshadow(
        &self,
        params: Parameters<tools::foreshadow::UpdateForeshadowParams>,
    ) -> Result<CallToolResult, ErrorData> {
        tools::foreshadow::update_foreshadow(self, params.0).await
    }

    /// Get previous/next scenes in story-time order for a scene.
    #[tool(
        description = "Get up to 3 previous and 3 next scenes by story_time_order fractional key for the given sceneId."
    )]
    async fn get_scene_timeline_neighbors(
        &self,
        params: Parameters<tools::timeline::GetSceneTimelineNeighborsParams>,
    ) -> Result<CallToolResult, ErrorData> {
        tools::timeline::get_scene_timeline_neighbors(self, params.0).await
    }

    /// Search across scenes, Codex entries, snippets, and chat messages using full-text search.
    #[tool(
        description = "Search across scenes, Codex entries, snippets, and chat messages using full-text search. Scope: 'all'|'scenes'|'codex'|'snippets'|'chat'."
    )]
    async fn search_project(
        &self,
        params: Parameters<tools::search::SearchProjectParams>,
    ) -> Result<CallToolResult, ErrorData> {
        tools::search::search_project(self, params.0).await
    }

    /// List all chat sessions in the project, optionally filtered by scene/node ID.
    #[tool(
        description = "List all chat sessions in the project, optionally filtered by scene/node ID."
    )]
    async fn list_chat_sessions(
        &self,
        params: Parameters<tools::chat::ListChatSessionsParams>,
    ) -> Result<CallToolResult, ErrorData> {
        tools::chat::list_chat_sessions(self, params.0).await
    }

    /// Read the message history of a chat session. Filter by anchor messages or limit count.
    #[tool(
        description = "Read the message history of a chat session. Returns the most recent `limit` messages in chronological order. Use anchors_only=true to return user messages and Tier-2 anchor AI messages (inserted to editor, Codex/Snippet extracted). starred_only is deprecated (maps to anchors_only). Response includes metadata."
    )]
    async fn read_chat_history(
        &self,
        params: Parameters<tools::chat::ReadChatHistoryParams>,
    ) -> Result<CallToolResult, ErrorData> {
        tools::chat::read_chat_history(self, params.0).await
    }

    /// List snippets (saved text fragments). Optionally filter by tag name.
    #[tool(
        description = "List snippets (saved text fragments). Optionally filter by tag name. Content is returned as Markdown."
    )]
    async fn list_snippets(
        &self,
        params: Parameters<tools::snippets::ListSnippetsParams>,
    ) -> Result<CallToolResult, ErrorData> {
        tools::snippets::list_snippets(self, params.0).await
    }

    /// Create a new Snippet. Disabled in readonly mode. knowledgeWrite gate.
    #[tool(description = "Create a new Snippet (saved text fragment). Disabled in readonly mode.")]
    async fn create_snippet(
        &self,
        params: Parameters<tools::snippets::CreateSnippetParams>,
    ) -> Result<CallToolResult, ErrorData> {
        tools::snippets::create_snippet(self, params.0).await
    }

    /// Get authorship attribution report: how much text was written by human vs AI.
    #[tool(
        description = "Get authorship attribution report showing human vs AI text contribution. Optionally filter to a single scene."
    )]
    async fn get_attribution_report(
        &self,
        params: Parameters<tools::stats::GetAttributionReportParams>,
    ) -> Result<CallToolResult, ErrorData> {
        tools::stats::get_attribution_report(self, params.0).await
    }

    /// Create a new Codex entry. Disabled in readonly mode.
    #[tool(
        description = "Create a new Codex entry (character, location, item, lore, or custom type). Disabled in readonly mode."
    )]
    async fn create_codex_entry(
        &self,
        params: Parameters<tools::codex::CreateCodexEntryParams>,
    ) -> Result<CallToolResult, ErrorData> {
        tools::codex::create_codex_entry(self, params.0).await
    }

    /// Update an existing Codex entry. Only provided fields are changed. Disabled in readonly mode.
    #[tool(
        description = "Update fields of an existing Codex entry. Only provided fields are changed. Disabled in readonly mode."
    )]
    async fn update_codex_entry(
        &self,
        params: Parameters<tools::codex::UpdateCodexEntryParams>,
    ) -> Result<CallToolResult, ErrorData> {
        tools::codex::update_codex_entry(self, params.0).await
    }

    /// One-shot curated writing context for a scene (read-only aggregate).
    #[tool(
        description = "Get a one-shot curated writing context for a scene: project info, chapter outlines, story-so-far synopses (reading order), the scene itself as Markdown (with synopsis/status/intent), story-time neighbors, foreshadows planted or resolved in the scene, project-wide open foreshadows, and Codex entries mentioned in the scene plus always-include entries. Both foreshadow sections include secret-marked items. Call this FIRST before drafting or analyzing prose for a scene — it replaces a dozen individual read calls. Read-only; hard caps report dropped counts."
    )]
    async fn get_writing_context(
        &self,
        params: Parameters<tools::context::GetWritingContextParams>,
    ) -> Result<CallToolResult, ErrorData> {
        tools::context::get_writing_context(self, params.0).await
    }

    /// Propose plain-text scene body prose (staged accept/reject in app). bodyWrite gate.
    #[tool(
        description = "Propose plain-text body prose for a scene. mode='append' (default) adds to the end; mode='insert' with anchor_text (a unique substring of an existing block, copied exactly from read_scene including names and any '@') inserts before/after that block. Staged for user accept/reject in the app unless headless auto-apply is enabled. Disabled in readonly mode. File-backed scenes are excluded."
    )]
    async fn propose_scene_body(
        &self,
        params: Parameters<tools::scene::ProposeSceneBodyParams>,
    ) -> Result<CallToolResult, ErrorData> {
        tools::scene::propose_scene_body(self, params.0).await
    }

    // ─── Chronicle (作中年表) ─────────────────────────────────────────────────

    /// List chronicle events in story (ordinal) order. Optional kind filter.
    #[tool(
        description = "List chronicle (作中年表) events in story order (ordinal). Each item includes id, title, kind, ordinal, version, startTime, startDate (calendar-formatted date string; null when there is no calendar or the granularity is unset), and primaryCharacter (resolved codex name). Pass an item's version unchanged as base_version to the next update_event, delete_event, or set_event_participants call. Optional kind filter: 'birth'|'death'|'generic'. Events may include revealScene {id, title, revealedToReader}: the scene where the author reveals the event to readers. Pass scene_id (the scene you are writing) to get revealedToReader. When it is false, or when you did not pass scene_id and you are writing a scene before revealScene, readers do not know the event yet, so do not write it as something readers already know."
    )]
    async fn list_events(
        &self,
        params: Parameters<tools::chronicle::ListEventsParams>,
    ) -> Result<CallToolResult, ErrorData> {
        tools::chronicle::list_events(self, params.0).await
    }

    /// Get one event's full detail: participants, scene links, causal relations.
    #[tool(
        description = "Get a chronicle event's full detail by event_id: title, note, kind, ordinal, version, start/end time, startDate/endDate (calendar-formatted date strings; null when there is no calendar or the granularity is unset), precision, primaryCharacter and location (resolved names), participants (codexId/name/role), stamped scenes (sceneId/title), and causal relations (cause/effect titles). Pass version unchanged as base_version to the next Event aggregate write. Returns null if the event is not in this project. Events may include revealScene {id, title, revealedToReader}: the scene where the author reveals the event to readers. Pass scene_id (the scene you are writing) to get revealedToReader. When it is false, or when you did not pass scene_id and you are writing a scene before revealScene, readers do not know the event yet, so do not write it as something readers already know."
    )]
    async fn get_event_detail(
        &self,
        params: Parameters<tools::chronicle::GetEventDetailParams>,
    ) -> Result<CallToolResult, ErrorData> {
        tools::chronicle::get_event_detail(self, params.0).await
    }

    /// Get a character's in-story career: involved events in order, with ages.
    #[tool(
        description = "Get a character's chronicle timeline by codex_id: the events they are primary in or participate in, in story order, each with ageAtEvent (computed from their birth event and the project calendar when both are known). Returns null if the codex entry is not found in this project. Events may include revealScene {id, title, revealedToReader}: the scene where the author reveals the event to readers. Pass scene_id (the scene you are writing) to get revealedToReader. When it is false, or when you did not pass scene_id and you are writing a scene before revealScene, readers do not know the event yet, so do not write it as something readers already know."
    )]
    async fn get_character_timeline(
        &self,
        params: Parameters<tools::chronicle::GetCharacterTimelineParams>,
    ) -> Result<CallToolResult, ErrorData> {
        tools::chronicle::get_character_timeline(self, params.0).await
    }

    /// Derive the world-state snapshot at a scene's story time (structured JSON).
    #[tool(
        description = "Get the chronicle world-state snapshot anchored at a scene (scene_id required): time (source/startTime/season), character statuses (alive/dead/unborn/unknown, age, last-known location), recent events, unresolved causal pairs, and off-page background. Includes a calendar summary when the project has a calendar. Identical structured JSON to the in-app get_chronicle_state tool. Returns null if there are no events or no scene_id. Events may include revealScene {id, title, revealedToReader}: the scene where the author reveals the event to readers. When revealedToReader is false, readers do not know it yet at the requested scene, so do not write it as something readers already know; when revealedToReader is absent, it was not judged."
    )]
    async fn get_chronicle_state(
        &self,
        params: Parameters<tools::chronicle::GetChronicleStateParams>,
    ) -> Result<CallToolResult, ErrorData> {
        tools::chronicle::get_chronicle_state(self, params.0).await
    }

    /// Create a chronicle event (tracked; undo-able). knowledgeWrite gate.
    #[tool(
        description = "Create a chronicle event: title, optional start_time (days from the in-world epoch), and precision (required for dated events: exact|approx|unknown); note, kind ('generic'|'birth'|'death', default generic), primary_codex_id, location_codex_id, end_time, start_minute/end_minute (time of day, 0-1439, 24h clock), start_granularity and end_granularity ('none'|'season'|'year'|'month'|'day'|'time'; inferred when omitted), participant_codex_ids, scene_ids. To put an undated event in the holding area, omit both dates and minutes and omit both granularities or use 'none'. Returns id, title, and the initial version; pass that version as base_version to the next Event aggregate write. Tracked (undo_journal + change_event). Disabled in readonly mode."
    )]
    async fn create_event(
        &self,
        params: Parameters<tools::chronicle::CreateEventParams>,
    ) -> Result<CallToolResult, ErrorData> {
        tools::chronicle::create_event(self, params.0).await
    }

    /// Update a chronicle event (only provided fields). knowledgeWrite gate.
    #[tool(
        description = "Update a chronicle event by event_id. base_version is required and must equal the version returned by create/list/detail/the previous write; stale versions fail without mutation. Only provided fields change (title, note, kind, precision (optional: exact|approx|unknown), primary_codex_id, location_codex_id, start_time, end_time, start_minute/end_minute (0-1439, 24h clock), start_granularity/end_granularity ('season'|'year'|'month'|'day'|'time'), reveal_scene_id (disclosure scene ID; omit to keep it or pass an empty string to clear it)). start_time cannot be null and start_granularity cannot be 'none'. If the date is uncertain, provide an estimated date and express the uncertainty with precision. A write-enabled connection pinned to one project can update author-owned fields, including the disclosure scene, without individual approval. Author-owned fields remain protected in all-projects mode. Explicit locks still apply. Returns the incremented version for the next write. Scoped to the active project. Tracked. Cannot be undone through the app's Undo command. Disabled in readonly mode."
    )]
    async fn update_event(
        &self,
        params: Parameters<tools::chronicle::UpdateEventParams>,
    ) -> Result<CallToolResult, ErrorData> {
        tools::chronicle::update_event(self, params.0).await
    }

    /// Delete a chronicle event (cascade snapshot). knowledgeWrite gate.
    #[tool(
        description = "Delete a chronicle event by event_id. Author-owned events are protected. base_version is required and must equal the latest version returned by create/list/detail/a previous write; stale versions fail without mutation. Its participants, scene links, and causal relations cascade. A snapshot is recorded before deletion. Scoped to the active project. Tracked. Cannot be undone through the app's Undo command. Disabled in readonly mode.",
        annotations(destructive_hint = true)
    )]
    async fn delete_event(
        &self,
        params: Parameters<tools::chronicle::EventIdParams>,
    ) -> Result<CallToolResult, ErrorData> {
        tools::chronicle::delete_event(self, params.0).await
    }

    /// Stamp an event onto a scene (scene↔event link). knowledgeWrite gate.
    #[tool(
        description = "Stamp a chronicle event onto a scene (scene_id + event_id; both must belong to the active project). Tracked. Disabled in readonly mode."
    )]
    async fn stamp_scene_event(
        &self,
        params: Parameters<tools::chronicle::SceneEventParams>,
    ) -> Result<CallToolResult, ErrorData> {
        tools::chronicle::stamp_scene_event(self, params.0).await
    }

    /// Remove a scene↔event stamp. knowledgeWrite gate.
    #[tool(
        description = "Remove a chronicle scene↔event stamp (scene_id + event_id). Tracked. Disabled in readonly mode.",
        annotations(destructive_hint = true)
    )]
    async fn unstamp_scene_event(
        &self,
        params: Parameters<tools::chronicle::SceneEventParams>,
    ) -> Result<CallToolResult, ErrorData> {
        tools::chronicle::unstamp_scene_event(self, params.0).await
    }

    /// Replace an event's participant set. knowledgeWrite gate.
    #[tool(
        description = "Replace a chronicle event's participant set with codex_entry_ids (full replacement). base_version is required and must equal the version returned by create/list/detail/the previous write; stale versions fail without mutation. Returns the incremented version for the next write. Tracked. Disabled in readonly mode."
    )]
    async fn set_event_participants(
        &self,
        params: Parameters<tools::chronicle::SetParticipantsParams>,
    ) -> Result<CallToolResult, ErrorData> {
        tools::chronicle::set_event_participants(self, params.0).await
    }

    /// Add a causal edge between two events. knowledgeWrite gate.
    #[tool(
        description = "Add a causal edge between two chronicle events (cause_event_id → effect_event_id; both must be in the active project; self-loops rejected). Tracked. Disabled in readonly mode."
    )]
    async fn add_event_relation(
        &self,
        params: Parameters<tools::chronicle::EventRelationParams>,
    ) -> Result<CallToolResult, ErrorData> {
        tools::chronicle::add_event_relation(self, params.0).await
    }

    /// Remove a causal edge between two events. knowledgeWrite gate.
    #[tool(
        description = "Remove a causal edge between two chronicle events (cause_event_id → effect_event_id). Tracked. Disabled in readonly mode.",
        annotations(destructive_hint = true)
    )]
    async fn remove_event_relation(
        &self,
        params: Parameters<tools::chronicle::EventRelationParams>,
    ) -> Result<CallToolResult, ErrorData> {
        tools::chronicle::remove_event_relation(self, params.0).await
    }

}

#[tool_handler]
impl rmcp::ServerHandler for GrimodexServer {
    async fn call_tool(
        &self,
        request: CallToolRequestParams,
        context: RequestContext<rmcp::RoleServer>,
    ) -> Result<CallToolResponse, ErrorData> {
        let lease = match profile_gate::admit(self.profile_paths.as_ref()) {
            Ok(lease) => lease,
            Err(denied) => {
                if let AdmissionDenied::Profile(reason) = denied {
                    tracing::debug!(?reason, "MCP profile state denied admission");
                }
                return deny_unadmitted_call().map(CallToolResponse::from);
            }
        };
        if request.name != "list_projects"
            && request.name != "select_project"
            && PROFILE_TOOL_LEDGER
                .iter()
                .any(|(name, access)| *name == request.name && *access == ToolAccess::Read)
        {
            self.ensure_read_policy(&self.project_id())?;
        }
        let slot = context.extensions.get::<ReplySlot>().cloned();
        if let Some(slot) = &slot {
            slot.mark_executed();
        }
        let tcc = rmcp::handler::server::tool::ToolCallContext::new(self, request, context);
        let result = Self::tool_router().call(tcc).await;
        if let Some(slot) = slot {
            slot.finish(lease);
        }
        result
    }

    fn get_info(&self) -> ServerConfig {
        Self::server_config()
    }
}

/// Close calls whose profile admission failed without reflecting request data.
fn deny_unadmitted_call() -> Result<CallToolResult, ErrorData> {
    Err(ErrorData::invalid_params(D2A_EGRESS_DENIED_MARKER, None))
}

#[cfg(test)]
mod license_tests {
    use super::*;
    use grimodex_core::license::{ActivatedLicense, LicenseFile};

    fn server_with_license_path(path: PathBuf) -> GrimodexServer {
        GrimodexServer::new_with_license_file(
            Connection::open_in_memory().expect("open in-memory DB"),
            "project-test".to_string(),
            false,
            false,
            "session-test".to_string(),
            grimodex_core::policy::AiPolicyToggles {
                chat: true,
                body_write: true,
                analysis: true,
                structure_write: true,
                knowledge_write: true,
            },
            Some(path),
        )
    }

    #[test]
    fn revoked_license_blocks_writes_only_in_licensed_builds() {
        let root = std::env::temp_dir().join(format!(
            "grimodex-mcp-server-license-{}",
            uuid::Uuid::new_v4()
        ));
        let path = root.join("license.json");
        let file = LicenseFile {
            license: Some(ActivatedLicense {
                key: "GRIM-TEST".to_string(),
                activation_id: "activation-test".to_string(),
                benefit_id: None,
                activated_at: None,
                last_validated_at: None,
                revoked_at: Some("2026-07-11T00:00:00Z".to_string()),
            }),
            ..LicenseFile::default()
        };
        grimodex_core::license::write_license_file(&path, &file).expect("write revoked fixture");

        let server = server_with_license_path(path);
        #[cfg(feature = "licensing")]
        assert!(server.ensure_license_allows_write().is_err());
        #[cfg(not(feature = "licensing"))]
        assert!(server.ensure_license_allows_write().is_ok());
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn missing_injected_file_reaches_fail_soft_trial_access() {
        let path = std::env::temp_dir()
            .join(format!(
                "grimodex-mcp-server-missing-{}",
                uuid::Uuid::new_v4()
            ))
            .join("license.json");
        let server = server_with_license_path(path);
        assert!(server.ensure_license_allows_write().is_ok());
    }
}

#[cfg(test)]
mod tool_route_tests {
    use super::{GrimodexServer, ToolAccess, D2A_EGRESS_DENIED_MARKER, PROFILE_TOOL_LEDGER};
    use crate::profile_gate::ProfilePaths;
    use crate::tools::policy_gate_tests::WRITE_TOOL_PAYLOADS;
    use grimodex_db::profile_lease::try_acquire_exclusive;
    use rmcp::model::{
        CallToolRequestParams, CallToolResponse, ClientJsonRpcMessage, ClientRequest, ErrorCode,
        Implementation, InitializeRequestParams, RequestId,
    };
    use rmcp::service::RequestContext;
    use rmcp::transport::async_rw::AsyncRwTransport;
    use rmcp::ServerHandler;
    use std::collections::HashSet;
    use std::path::{Path, PathBuf};

    pub(super) type Arguments = serde_json::Map<String, serde_json::Value>;
    pub(super) type CallOutcome = Result<CallToolResponse, rmcp::ErrorData>;

    const FULL_POLICY: &str = r#"{"preset":"full","toggles":{"chat":true,"bodyWrite":true,"analysis":true,"structureWrite":true,"knowledgeWrite":true}}"#;

    pub(super) fn test_database() -> (PathBuf, PathBuf) {
        let root = std::env::temp_dir().join(format!(
            "grimodex-mcp-router-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir(&root).expect("create test directory");
        let db_path = root.join("grimodex.sqlite");
        let database = grimodex_db::Database::new(&db_path).expect("open test database");
        database.migrate().expect("create current schema");
        database
            .with_conn(|conn| {
                conn.execute(
                    "INSERT INTO projects (id, title, ai_policy) VALUES ('p1', 'Novel', ?1)",
                    [FULL_POLICY],
                )?;
                conn.execute(
                    "INSERT INTO projects (id, title, ai_policy) VALUES ('p2', 'Target Novel', ?1)",
                    [FULL_POLICY],
                )?;
                Ok(())
            })
            .expect("seed test project");
        drop(database);
        (root, db_path)
    }

    pub(super) fn fixture_server(db_path: &Path, readonly: bool) -> GrimodexServer {
        fixture_server_with_connection(
            rusqlite::Connection::open(db_path).expect("open test database connection"),
            readonly,
        )
    }

    fn all_projects_server(db_path: &Path, current_project: &str) -> GrimodexServer {
        GrimodexServer::new(
            rusqlite::Connection::open(db_path).expect("open test database connection"),
            current_project.to_string(),
            true,
            false,
            "session-test".to_string(),
            grimodex_core::policy::AiPolicyToggles {
                chat: true,
                body_write: true,
                analysis: true,
                structure_write: true,
                knowledge_write: true,
            },
        )
    }

    fn fixture_server_with_connection(
        connection: rusqlite::Connection,
        readonly: bool,
    ) -> GrimodexServer {
        GrimodexServer::new(
            connection,
            "p1".to_string(),
            false,
            readonly,
            "session-test".to_string(),
            grimodex_core::policy::AiPolicyToggles {
                chat: true,
                body_write: true,
                analysis: true,
                structure_write: true,
                knowledge_write: true,
            },
        )
    }

    pub(super) fn profile_paths(root: &Path, name: &str) -> ProfilePaths {
        let user_data = root.join(name);
        std::fs::create_dir_all(&user_data).expect("create profile test directory");
        ProfilePaths {
            state_file: user_data.join("profile-egress.json"),
            user_data,
        }
    }

    pub(super) fn write_profile_state(paths: &ProfilePaths, restricted: bool) {
        let state = serde_json::json!({
            "schemaVersion": 2,
            "profileId": "profile",
            "callerEpoch": 1,
            "restricted": restricted,
        });
        std::fs::write(&paths.state_file, state.to_string()).expect("write profile state");
    }

    pub(super) fn write_tool_arguments(name: &str) -> Arguments {
        let (_, payload) = WRITE_TOOL_PAYLOADS
            .iter()
            .find(|(tool_name, _)| *tool_name == name)
            .unwrap_or_else(|| panic!("missing shared payload for {name}"));
        serde_json::from_str::<serde_json::Value>(payload)
            .expect("valid shared tool payload")
            .as_object()
            .expect("shared payload is an object")
            .clone()
    }

    pub(super) async fn call_tool_requests(
        server: GrimodexServer,
        requests: impl IntoIterator<Item = (String, Arguments)>,
    ) -> Vec<(String, CallOutcome)> {
        call_tool_requests_with_project_id(server, requests).await.0
    }

    async fn call_tool_requests_with_project_id(
        server: GrimodexServer,
        requests: impl IntoIterator<Item = (String, Arguments)>,
    ) -> (Vec<(String, CallOutcome)>, String) {
        let (server_io, _client_io) = tokio::io::duplex(64 * 1024);
        let (server_read, server_write) = tokio::io::split(server_io);
        let server_transport =
            AsyncRwTransport::<rmcp::RoleServer, _, _>::new(server_read, server_write);
        let (_client_read, mut client_write) = tokio::io::split(_client_io);
        let initialize = ClientJsonRpcMessage::request(
            ClientRequest::InitializeRequest(rmcp::model::InitializeRequest::new(
                InitializeRequestParams::new(
                    Default::default(),
                    Implementation::new("shutdown-test", "0.0.0"),
                ),
            )),
            RequestId::Number(1),
        );
        let encoded = serde_json::to_vec(&initialize).expect("serialize initialize");
        use tokio::io::AsyncWriteExt;
        client_write
            .write_all(&encoded)
            .await
            .expect("write initialize");
        client_write
            .write_all(b"\n")
            .await
            .expect("frame initialize");
        let running = rmcp::serve_server(server, server_transport)
            .await
            .expect("initialize server");
        let peer = running.peer().clone();
        let mut outcomes = Vec::new();
        for (id, (name, arguments)) in requests.into_iter().enumerate() {
            let request = CallToolRequestParams::new(name.clone()).with_arguments(arguments);
            let context = RequestContext::new(RequestId::Number(id as i64 + 2), peer.clone());
            let result = running
                .service()
                .call_tool(request, context)
                .await;
            outcomes.push((name, result));
        }
        let project_id = running.service().project_id();
        running.cancel().await.expect("close test server");
        (outcomes, project_id)
    }

    fn codex_entry_count(db_path: &Path) -> i64 {
        rusqlite::Connection::open(db_path)
            .expect("open database for count")
            .query_row("SELECT COUNT(*) FROM codex_entries", [], |row| row.get(0))
            .expect("count Codex entries")
    }

    pub(super) fn database_snapshot(db_path: &Path) -> Vec<(String, Vec<String>)> {
        let conn = rusqlite::Connection::open(db_path).expect("open database snapshot");
        let table_names = {
            let mut statement = conn
                .prepare(
                    "SELECT name FROM sqlite_schema
                     WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
                )
                .expect("list database tables");
            statement
                .query_map([], |row| row.get::<_, String>(0))
                .expect("query database tables")
                .collect::<Result<Vec<_>, _>>()
                .expect("read database table names")
        };
        table_names
            .into_iter()
            .map(|name| {
                let quoted_name = name.replace('"', "\"\"");
                let mut statement = conn
                    .prepare(&format!("SELECT * FROM \"{quoted_name}\""))
                    .expect("prepare table snapshot");
                let column_count = statement.column_count();
                let mut rows = statement.query([]).expect("query table snapshot");
                let mut values = Vec::new();
                while let Some(row) = rows.next().expect("read table snapshot row") {
                    let row_values = (0..column_count)
                        .map(|index| {
                            row.get::<_, rusqlite::types::Value>(index)
                                .expect("read table snapshot value")
                        })
                        .collect::<Vec<_>>();
                    values.push(format!("{row_values:?}"));
                }
                values.sort();
                (name, values)
            })
            .collect()
    }

    pub(super) fn assert_unadmitted_error(name: &str, result: CallOutcome) {
        let error = result.expect_err("unadmitted tool call must be stopped");
        assert_eq!(error.code, ErrorCode::INVALID_PARAMS, "{name}");
        assert_eq!(error.message.as_ref(), D2A_EGRESS_DENIED_MARKER, "{name}");
        assert!(error.data.is_none(), "{name}");
    }

    fn assert_not_unadmitted_error(name: &str, result: CallOutcome) {
        if let Err(error) = result {
            assert!(
                !error.message.starts_with(D2A_EGRESS_DENIED_MARKER),
                "{name} was refused before router dispatch: {error:?}"
            );
        }
    }

    async fn assert_every_tool_denied(server: GrimodexServer, db_path: &Path) {
        let payload = serde_json::json!({
            "scene_id": "scene-with-a-large-body",
            "title": "scene-title-".repeat(100_000),
            "chat_message": "chat-content-".repeat(100_000),
        })
        .as_object()
        .expect("large test payload is an object")
        .clone();
        let requests = PROFILE_TOOL_LEDGER
            .iter()
            .map(|(name, _)| ((*name).to_string(), payload.clone()))
            .chain(std::iter::once((
                "create_codex_entry".to_string(),
                write_tool_arguments("create_codex_entry"),
            )));
        let outcomes = call_tool_requests(server, requests).await;
        for (name, result) in outcomes {
            assert_unadmitted_error(&name, result);
        }
        assert_eq!(codex_entry_count(db_path), 0, "handler side effect");
    }

    #[tokio::test]
    async fn unadmitted_profile_denies_every_routed_tool_before_handler_dispatch() {
        let (root, db_path) = test_database();
        let server = fixture_server(&db_path, false).with_profile_paths(None);
        assert_every_tool_denied(server, &db_path).await;

        let restricted_paths = profile_paths(&root, "restricted");
        write_profile_state(&restricted_paths, true);
        let server = fixture_server(&db_path, false).with_profile_paths(Some(restricted_paths));
        assert_every_tool_denied(server, &db_path).await;

        let broken_paths = profile_paths(&root, "broken");
        std::fs::write(&broken_paths.state_file, b"{").expect("write broken profile state");
        let server = fixture_server(&db_path, false).with_profile_paths(Some(broken_paths));
        assert_every_tool_denied(server, &db_path).await;

        let busy_paths = profile_paths(&root, "busy");
        write_profile_state(&busy_paths, false);
        let exclusive = try_acquire_exclusive(&busy_paths.user_data).expect("hold exclusive lease");
        let server = fixture_server(&db_path, false).with_profile_paths(Some(busy_paths));
        assert_every_tool_denied(server, &db_path).await;
        drop(exclusive);
        std::fs::remove_dir_all(root).expect("remove test directory");
    }

    #[tokio::test]
    async fn admitted_profile_dispatches_every_routed_tool_to_its_handler() {
        let (root, db_path) = test_database();
        for (index, write_state) in [false, true].into_iter().enumerate() {
            let paths = profile_paths(&root, &format!("open-{index}"));
            if write_state {
                write_profile_state(&paths, false);
            } else {
                assert!(!paths.state_file.exists(), "missing state is open");
            }
            let user_data = paths.user_data.clone();
            let server = fixture_server(&db_path, false).with_profile_paths(Some(paths));
            let malformed = serde_json::json!({"not_a_tool_argument": true})
                .as_object()
                .expect("malformed payload is an object")
                .clone();
            let requests = PROFILE_TOOL_LEDGER
                .iter()
                .map(|(name, _)| ((*name).to_string(), malformed.clone()))
                .chain(std::iter::once((
                    "no_such_tool".to_string(),
                    malformed.clone(),
                )));
            let outcomes = call_tool_requests(server, requests).await;
            for (name, result) in outcomes {
                assert_not_unadmitted_error(&name, result);
            }
            let exclusive = try_acquire_exclusive(&user_data)
                .expect("profile lease is released after handler completion");
            drop(exclusive);
        }
        std::fs::remove_dir_all(root).expect("remove test directory");
    }

    #[tokio::test]
    async fn admitted_calls_reach_real_handlers_and_return_data() {
        let (root, db_path) = test_database();
        let paths = profile_paths(&root, "open");
        let server = fixture_server(&db_path, false).with_profile_paths(Some(paths));
        let outcomes = call_tool_requests(
            server,
            [
                ("get_project".to_string(), Arguments::new()),
                (
                    "create_codex_entry".to_string(),
                    write_tool_arguments("create_codex_entry"),
                ),
            ],
        )
        .await;
        let mut outcomes = outcomes.into_iter();
        let project = outcomes
            .next()
            .expect("get_project response")
            .1
            .expect("get_project succeeds");
        let project = match project {
            CallToolResponse::Complete(result) => result,
            _ => panic!("get_project returns a completed result"),
        };
        let project_text = project.content[0]
            .as_text()
            .expect("get_project returns text")
            .text
            .as_str();
        assert!(project_text.contains("Novel"), "real project data is returned");
        outcomes
            .next()
            .expect("create_codex_entry response")
            .1
            .expect("create_codex_entry succeeds");
        assert_eq!(codex_entry_count(&db_path), 1, "write reaches database");
        std::fs::remove_dir_all(root).expect("remove test directory");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn admitted_call_holds_profile_lease_while_handler_waits_for_database_lock() {
        use std::time::Duration;

        let (root, db_path) = test_database();
        let paths = profile_paths(&root, "open");
        let user_data = paths.user_data.clone();
        let connection = rusqlite::Connection::open(&db_path).expect("open server connection");
        connection
            .busy_timeout(Duration::from_secs(5))
            .expect("wait for SQLite writer lock");
        let server = fixture_server_with_connection(connection, false)
            .with_profile_paths(Some(paths));
        let writer = rusqlite::Connection::open(&db_path).expect("open lock-holding connection");
        writer
            .execute_batch("BEGIN IMMEDIATE")
            .expect("hold SQLite writer lock");
        let lock_probe = rusqlite::Connection::open(&db_path).expect("open lock probe");
        lock_probe
            .busy_timeout(Duration::ZERO)
            .expect("make lock probe nonblocking");
        assert!(
            lock_probe.execute_batch("BEGIN IMMEDIATE").is_err(),
            "test writer lock blocks a second SQLite writer"
        );

        let mut call = tokio::spawn(call_tool_requests(
            server,
            [(
                "create_codex_entry".to_string(),
                write_tool_arguments("create_codex_entry"),
            )],
        ));
        // The call is admitted within milliseconds and then waits on the SQLite writer lock
        // (busy_timeout 5 s). Probe only after that settling time: an earlier exclusive probe
        // could itself make the call's shared admission fail.
        let early_result = tokio::time::timeout(Duration::from_millis(1000), &mut call).await;
        let handler_stayed_pending = early_result.is_err();
        let lease_busy_during_handler = matches!(
            try_acquire_exclusive(&user_data),
            Err(grimodex_db::profile_lease::ProfileLeaseError::Busy)
        );

        writer
            .execute_batch("COMMIT")
            .expect("release SQLite writer lock");
        let outcomes = match early_result {
            Ok(result) => result.expect("join tool call"),
            Err(_) => tokio::time::timeout(Duration::from_secs(5), call)
                .await
                .expect("handler completes after writer lock release")
                .expect("join tool call"),
        };

        outcomes[0]
            .1
            .as_ref()
            .expect("create_codex_entry succeeds after lock release");
        assert!(
            lease_busy_during_handler,
            "profile lease stays held while the routed handler is active"
        );
        assert!(
            handler_stayed_pending,
            "handler waits for the held SQLite writer lock until commit"
        );
        let exclusive = try_acquire_exclusive(&user_data)
            .expect("profile lease is released after handler completion");
        drop(exclusive);
        std::fs::remove_dir_all(root).expect("remove test directory");
    }

    #[tokio::test]
    async fn direct_call_releases_the_profile() {
        let (root, db_path) = test_database();
        let paths = profile_paths(&root, "client");
        let profile = paths.user_data.clone();
        let server = fixture_server(&db_path, false).with_profile_paths(Some(paths));
        let calls = [("get_project".to_owned(), Arguments::new())];
        let outcomes = call_tool_requests(server, calls).await;
        assert!(outcomes[0].1.is_ok());
        try_acquire_exclusive(&profile).expect("profile available after the call");
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn readonly_server_refuses_every_write_tool_through_the_router() {
        let (root, db_path) = test_database();
        let before = database_snapshot(&db_path);
        let paths = profile_paths(&root, "open");
        write_profile_state(&paths, false);
        let server = fixture_server(&db_path, true).with_profile_paths(Some(paths));
        let requests = WRITE_TOOL_PAYLOADS
            .iter()
            .map(|(name, payload)| {
                let arguments = serde_json::from_str::<serde_json::Value>(payload)
                    .expect("valid shared write payload")
                    .as_object()
                    .expect("write payload is an object")
                    .clone();
                ((*name).to_string(), arguments)
            })
            .chain(std::iter::once((
                "get_codex_entry".to_string(),
                serde_json::json!({"entry_id": 7})
                    .as_object()
                    .expect("invalid read payload is an object")
                    .clone(),
            )));
        let mut outcomes = call_tool_requests(server, requests).await.into_iter();
        for _ in 0..WRITE_TOOL_PAYLOADS.len() {
            let (name, result) = outcomes.next().expect("write tool response");
            let error = result.expect_err("readonly write must be rejected");
            assert_eq!(error.code, ErrorCode::INVALID_PARAMS, "{name}");
            assert_eq!(
                error.message.as_ref(),
                "Server is running in readonly mode; write tools are disabled",
                "{name}"
            );
        }
        let read_result = outcomes
            .next()
            .expect("read tool response")
            .1;
        let read_error = match read_result {
            Err(error) => error.message.to_string(),
            Ok(CallToolResponse::Complete(result)) => {
                assert_eq!(result.is_error, Some(true));
                result.content[0]
                    .as_text()
                    .expect("malformed read payload returns text error")
                    .text
                    .clone()
            }
            Ok(_) => panic!("malformed read payload returns an error"),
        };
        assert!(!read_error.starts_with(D2A_EGRESS_DENIED_MARKER));
        assert!(!read_error.contains("readonly mode"));
        assert_eq!(database_snapshot(&db_path), before, "readonly DB unchanged");
        std::fs::remove_dir_all(root).expect("remove test directory");
    }

    #[tokio::test]
    async fn project_read_tools_obey_current_ai_policy() {
        let (root, db_path) = test_database();
        let conn = rusqlite::Connection::open(&db_path).expect("open fixture database");
        conn.execute(
            "UPDATE projects SET ai_policy = ?1 WHERE id = 'p1'",
            [r#"{"preset":"off","toggles":{"chat":false,"bodyWrite":false,"analysis":false}}"#],
        )
        .expect("set Off policy");
        drop(conn);
        let off_paths = profile_paths(&root, "off-open");
        let off_outcome = call_tool_requests(
            fixture_server(&db_path, false).with_profile_paths(Some(off_paths)),
            [("get_project".to_string(), Arguments::new())],
        )
        .await
        .pop()
        .expect("get_project outcome")
        .1;
        let error = off_outcome.expect_err("Off project read is denied");
        assert!(
            error.to_string().contains(super::AI_POLICY_OFF_DENIAL)
                || format!("{error:?}").contains(super::AI_POLICY_OFF_DENIAL),
            "{error:?}; {error}"
        );

        let (on_root, on_db_path) = test_database();
        let on_paths = profile_paths(&on_root, "on-open");
        let on_outcome = call_tool_requests(
            fixture_server(&on_db_path, false).with_profile_paths(Some(on_paths)),
            [("get_project".to_string(), Arguments::new())],
        )
        .await
        .pop()
        .expect("get_project outcome")
        .1;
        assert!(on_outcome.is_ok(), "On project remains readable");
        std::fs::remove_dir_all(root).expect("remove Off fixture");
        std::fs::remove_dir_all(on_root).expect("remove On fixture");
    }

    #[tokio::test]
    async fn switching_from_off_current_policy_to_enabled_target_succeeds() {
        let (root, db_path) = test_database();
        let conn = rusqlite::Connection::open(&db_path).expect("open test database connection");
        conn.execute(
            "UPDATE projects SET ai_policy = ?1 WHERE id = 'p1'",
            [r#"{"preset":"off","toggles":{"chat":false,"bodyWrite":false,"analysis":false}}"#],
        )
        .expect("set current Off policy");
        drop(conn);
        let server = all_projects_server(&db_path, "p1").with_profile_paths(Some(profile_paths(&root, "switch-on")));
        let (outcomes, selected_project) = call_tool_requests_with_project_id(
            server,
            [("select_project".to_string(), serde_json::json!({"project_id":"p2"}).as_object().unwrap().clone())],
        )
        .await;
        let outcome = outcomes.into_iter().next().expect("select_project outcome").1;
        assert!(outcome.is_ok(), "target policy controls switching: {outcome:?}");
        assert_eq!(selected_project, "p2", "successful switch selects target");
        std::fs::remove_dir_all(root).expect("remove test directory");
    }

    #[tokio::test]
    async fn switching_from_off_to_off_target_is_denied_without_target_details() {
        let (root, db_path) = test_database();
        let conn = rusqlite::Connection::open(&db_path).expect("open test database connection");
        conn.execute(
            "UPDATE projects SET ai_policy = ?1 WHERE id = 'p1'",
            [r#"{"preset":"off","toggles":{"chat":false,"bodyWrite":false,"analysis":false}}"#],
        )
        .expect("set current Off policy");
        conn.execute(
            "UPDATE projects SET title = 'Secret Target Name', ai_policy = ?1 WHERE id = 'p2'",
            [r#"{"preset":"off","toggles":{"chat":false,"bodyWrite":false,"analysis":false}}"#],
        )
        .expect("set target Off policy");
        drop(conn);
        let server = all_projects_server(&db_path, "p1").with_profile_paths(Some(profile_paths(&root, "switch-off")));
        let (outcomes, selected_project) = call_tool_requests_with_project_id(
            server,
            [("select_project".to_string(), serde_json::json!({"project_id":"p2"}).as_object().unwrap().clone())],
        )
        .await;
        let outcome = outcomes.into_iter().next().expect("select_project outcome").1;
        let error = outcome.expect_err("Off target is denied");
        let message = format!("{error:?} {error}");
        assert!(message.contains(super::AI_POLICY_OFF_DENIAL), "{message}");
        assert!(!message.contains("Secret Target Name"), "{message}");
        assert!(!message.contains("preset") && !message.contains("bodyWrite"), "{message}");
        assert_eq!(selected_project, "p1", "denied switch preserves current project");
        std::fs::remove_dir_all(root).expect("remove test directory");
    }

    #[tokio::test]
    async fn switching_to_off_target_is_denied_from_enabled_current_policy() {
        let (root, db_path) = test_database();
        let conn = rusqlite::Connection::open(&db_path).expect("open test database connection");
        conn.execute(
            "UPDATE projects SET ai_policy = ?1 WHERE id = 'p2'",
            [r#"{"preset":"off","toggles":{"chat":false,"bodyWrite":false,"analysis":false}}"#],
        )
        .expect("set target Off policy");
        drop(conn);
        let server = all_projects_server(&db_path, "p1").with_profile_paths(Some(profile_paths(&root, "switch-enabled")));
        let (outcomes, selected_project) = call_tool_requests_with_project_id(
            server,
            [("select_project".to_string(), serde_json::json!({"project_id":"p2"}).as_object().unwrap().clone())],
        )
        .await;
        let outcome = outcomes.into_iter().next().expect("select_project outcome").1;
        let error = outcome.expect_err("Off target is denied regardless of current policy");
        assert!(format!("{error:?} {error}").contains(super::AI_POLICY_OFF_DENIAL));
        assert_eq!(selected_project, "p1", "denied switch preserves current project");
        std::fs::remove_dir_all(root).expect("remove test directory");
    }

    #[test]
    fn ledger_classifies_writes_exactly_as_the_policy_gate_matrix() {
        let ledger_writes: HashSet<&str> = PROFILE_TOOL_LEDGER
            .iter()
            .filter(|(_, access)| *access == ToolAccess::Write)
            .map(|(name, _)| *name)
            .collect();
        let policy_writes: HashSet<&str> = WRITE_TOOL_PAYLOADS
            .iter()
            .map(|(name, _)| *name)
            .collect();
        assert_eq!(policy_writes.len(), WRITE_TOOL_PAYLOADS.len());
        assert_eq!(ledger_writes.len(), 14);
        assert_eq!(ledger_writes, policy_writes);
    }

    #[test]
    fn data_deleting_tools_carry_destructive_hint_only() {
        // tools/list と同じ一覧から、削除の道具だけに破壊的操作の印が出ることを確かめる。
        let mut destructive: Vec<String> = GrimodexServer::tool_router()
            .list_all()
            .into_iter()
            .filter(|tool| {
                tool.annotations
                    .as_ref()
                    .and_then(|annotations| annotations.destructive_hint)
                    == Some(true)
            })
            .map(|tool| tool.name.to_string())
            .collect();
        destructive.sort();
        assert_eq!(
            destructive,
            vec![
                "delete_event".to_string(),
                "remove_event_relation".to_string(),
                "unstamp_scene_event".to_string(),
            ]
        );
        for tool in GrimodexServer::tool_router().list_all() {
            let hint = tool.annotations.as_ref().and_then(|a| a.destructive_hint);
            assert!(
                hint.is_none() || destructive.iter().any(|name| name == tool.name.as_ref()),
                "{} must not carry a destructive hint",
                tool.name
            );
        }
    }

    #[test]
    fn mount_detach_is_not_an_mcp_tool_or_write_parameter() {
        for tool in GrimodexServer::tool_router().list_all() {
            assert_ne!(tool.name, "tree_node_patch");
            let schema = serde_json::to_string(&tool.input_schema).unwrap();
            for field in ["sourceUri", "source_uri", "external.roots"] {
                assert!(!schema.contains(field), "{}: {field}", tool.name);
            }
        }
    }

    #[test]
    fn structure_health_decision_is_not_an_mcp_tool() {
        // The decision write (narrative_structure_health_decide) is reachable only through the
        // Electron human-direct route. No standalone tool may expose the structure-health path.
        let names: Vec<String> = GrimodexServer::tool_router()
            .list_all()
            .into_iter()
            .map(|tool| tool.name.into_owned())
            .collect();
        assert!(
            names.iter().all(|name| !name.contains("structure_health")),
            "no standalone MCP tool may expose the structure-health decision path"
        );
    }

    #[test]
    fn temporal_inputs_are_not_mcp_tools() {
        let tools = GrimodexServer::tool_router().list_all();
        for name in PROFILE_TOOL_LEDGER
            .iter()
            .map(|(name, _)| *name)
            .chain(tools.iter().map(|tool| tool.name.as_ref()))
        {
            assert!(
                !name.contains("chronicle_temporal") && !name.contains("temporal_inputs"),
                "{name}"
            );
        }
    }

    #[test]
    fn tool_access_classification_matches_every_router_tool() {
        let ledger_names: HashSet<&str> = PROFILE_TOOL_LEDGER
            .iter()
            .map(|(name, _)| *name)
            .collect();
        assert_eq!(
            ledger_names.len(),
            PROFILE_TOOL_LEDGER.len(),
            "the tool inventory must not contain duplicate tool names"
        );
        let router_names: HashSet<String> = GrimodexServer::tool_router()
            .list_all()
            .into_iter()
            .map(|tool| tool.name.into_owned())
            .collect();
        assert_eq!(ledger_names.len(), router_names.len());
        assert_eq!(
            ledger_names,
            router_names.iter().map(String::as_str).collect(),
            "every generated router tool must have an explicit test classification"
        );
        assert!(ledger_names.contains("select_project"));
    }

    #[test]
    fn standalone_tools_exclude_relation_category_writes() {
        for tool in GrimodexServer::tool_router().list_all() {
            let definition = serde_json::to_string(&tool).unwrap();
            assert!(!definition.contains("relation.category.set"));
            assert!(!tool.name.contains("relation_category"));
        }
    }

    #[test]
    fn standalone_mcp_tool_names_are_pinned_without_identity_correction() {
        let mut router_names: Vec<String> = GrimodexServer::tool_router()
            .list_all()
            .into_iter()
            .map(|tool| tool.name.into_owned())
            .collect();
        router_names.sort();
        assert!(!router_names
            .iter()
            .any(|name| name.contains("identity_correction")));
        assert_eq!(
            router_names,
            [
                "add_event_relation",
                "create_codex_entry",
                "create_event",
                "create_foreshadow",
                "create_snippet",
                "delete_event",
                "find_related_entries",
                "get_attribution_report",
                "get_chapter_summaries",
                "get_character_timeline",
                "get_chronicle_state",
                "get_codex_entry",
                "get_event_detail",
                "get_foreshadow_detail",
                "get_project",
                "get_project_stats",
                "get_scene_timeline_neighbors",
                "get_writing_context",
                "list_chat_sessions",
                "list_codex_entries",
                "list_codex_tags",
                "list_events",
                "list_open_foreshadows",
                "list_projects",
                "list_snippets",
                "list_tree",
                "propose_scene_body",
                "read_chat_history",
                "read_scene",
                "read_scenes_batch",
                "remove_event_relation",
                "search_codex_by_tags",
                "search_project",
                "select_project",
                "set_event_participants",
                "stamp_scene_event",
                "unstamp_scene_event",
                "update_codex_entry",
                "update_event",
                "update_foreshadow",
            ]
        );
    }

    #[test]
    fn registered_event_write_tools_do_not_publish_secret() {
        let tools = GrimodexServer::tool_router().list_all();
        for name in ["create_event", "update_event"] {
            let tool = tools
                .iter()
                .find(|tool| tool.name == name)
                .unwrap_or_else(|| panic!("{name} is registered"));
            let properties = tool
                .input_schema
                .get("properties")
                .and_then(|value| value.as_object())
                .unwrap_or_else(|| panic!("{name} publishes input properties"));
            assert!(
                !properties.contains_key("secret"),
                "{name} must not publish the retired secret input"
            );
            assert!(
                properties.contains_key("reveal_scene_id"),
                "{name} still publishes the disclosure scene input"
            );
        }
    }

    #[test]
    fn registered_chronicle_read_tools_accept_scene_id() {
        let tools = GrimodexServer::tool_router().list_all();
        for name in ["list_events", "get_event_detail", "get_character_timeline"] {
            let tool = tools
                .iter()
                .find(|tool| tool.name == name)
                .unwrap_or_else(|| panic!("{name} is registered"));
            let properties = tool
                .input_schema
                .get("properties")
                .and_then(|value| value.as_object())
                .unwrap_or_else(|| panic!("{name} publishes input properties"));
            assert!(
                properties.contains_key("scene_id"),
                "{name} accepts the optional scene_id"
            );
        }
    }

    #[test]
    fn registered_foreshadow_write_tools_do_not_publish_secret() {
        let tools = GrimodexServer::tool_router().list_all();
        for name in ["create_foreshadow", "update_foreshadow"] {
            let tool = tools
                .iter()
                .find(|tool| tool.name == name)
                .unwrap_or_else(|| panic!("{name} is registered"));
            let properties = tool
                .input_schema
                .get("properties")
                .and_then(|value| value.as_object())
                .unwrap_or_else(|| panic!("{name} publishes input properties"));
            assert!(
                !properties.contains_key("secret"),
                "{name} must not publish the retired secret input"
            );
        }
    }

    #[test]
    fn registered_list_open_foreshadows_publishes_include_settled() {
        let tools = GrimodexServer::tool_router().list_all();
        let tool = tools
            .iter()
            .find(|tool| tool.name == "list_open_foreshadows")
            .expect("list_open_foreshadows is registered");
        let properties = tool
            .input_schema
            .get("properties")
            .and_then(|value| value.as_object())
            .expect("list_open_foreshadows publishes input properties");
        assert!(properties.contains_key("include_settled"));
    }
}

#[cfg(test)]
mod router_hidden_tests;
