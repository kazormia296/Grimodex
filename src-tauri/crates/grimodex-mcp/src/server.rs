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
use crate::tools;

/// All standalone MCP tool calls remain disabled until the later D2b-2
/// contract.  The inventory below is test-only bookkeeping so a newly added
/// router tool cannot silently escape review; it is not an allow-list.
#[cfg(test)]
const PROFILE_TOOL_LEDGER: &[&str] = &[
    "list_projects",
    "select_project",
    "get_project",
    "get_project_stats",
    "list_tree",
    "read_scene",
    "read_scenes_batch",
    "list_codex_entries",
    "get_codex_entry",
    "list_codex_tags",
    "find_related_entries",
    "search_codex_by_tags",
    "get_chapter_summaries",
    "list_open_foreshadows",
    "get_foreshadow_detail",
    "create_foreshadow",
    "update_foreshadow",
    "get_scene_timeline_neighbors",
    "search_project",
    "list_chat_sessions",
    "read_chat_history",
    "list_snippets",
    "create_snippet",
    "get_attribution_report",
    "create_codex_entry",
    "update_codex_entry",
    "get_writing_context",
    "propose_scene_body",
    "list_events",
    "get_event_detail",
    "get_character_timeline",
    "get_chronicle_state",
    "create_event",
    "update_event",
    "delete_event",
    "stamp_scene_event",
    "unstamp_scene_event",
    "set_event_participants",
    "add_event_relation",
    "remove_event_relation",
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
    ErrorData::internal_error("internal error".to_string(), None)
}

pub(crate) const INVALID_POLICY_WRITE_DENIAL: &str =
    "AI policy is invalid; write tools are disabled";
pub(crate) const PROJECT_UNAVAILABLE_WRITE_DENIAL: &str =
    "Project is unavailable; write tools are disabled";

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
    /// licensing feature 無効ビルド (ベータ) では常に許可。fail-soft:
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
        description = "Propose plain-text body prose for a scene. mode='append' (default) adds to the end; mode='insert' with anchor_text (a unique substring of an existing block, from read_scene) inserts before/after that block. Staged for user accept/reject in the app unless headless auto-apply is enabled. Disabled in readonly mode. File-backed scenes are excluded."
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
        description = "Create a chronicle event: title, start_time (required, days from the in-world epoch), and precision (required: exact|approx|unknown); note, kind ('generic'|'birth'|'death', default generic), primary_codex_id, location_codex_id, end_time, start_minute/end_minute (time of day, 0-1439, 24h clock), start_granularity ('season'|'year'|'month'|'day'|'time'; omitted values are inferred from the supplied date/time), end_granularity ('none'|'season'|'year'|'month'|'day'|'time'), participant_codex_ids, scene_ids. start_granularity cannot be 'none'. If the date is uncertain, provide an estimated date and express the uncertainty with precision. Returns id, title, and the initial version; pass that version as base_version to the next Event aggregate write. Tracked (undo_journal + change_event). Disabled in readonly mode."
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
        description = "Delete a chronicle event by event_id. Author-owned events are protected. base_version is required and must equal the latest version returned by create/list/detail/a previous write; stale versions fail without mutation. Its participants, scene links, and causal relations cascade. A snapshot is recorded before deletion. Scoped to the active project. Tracked. Cannot be undone through the app's Undo command. Disabled in readonly mode."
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
        description = "Remove a chronicle scene↔event stamp (scene_id + event_id). Tracked. Disabled in readonly mode."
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
        description = "Remove a causal edge between two chronicle events (cause_event_id → effect_event_id). Tracked. Disabled in readonly mode."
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
        _context: RequestContext<rmcp::RoleServer>,
    ) -> Result<CallToolResponse, ErrorData> {
        let _lease = match profile_gate::admit(self.profile_paths.as_ref()) {
            Ok(lease) => lease,
            Err(denied) => {
                if let AdmissionDenied::Profile(reason) = denied {
                    tracing::debug!(?reason, "MCP profile state denied admission");
                }
                return deny_tool_call(request).map(CallToolResponse::from);
            }
        };
        deny_tool_call(request).map(CallToolResponse::from)
    }

    fn get_info(&self) -> ServerConfig {
        ServerConfig::new(ServerCapabilities::builder().enable_tools().build())
    }
}

fn deny_tool_call(_request: CallToolRequestParams) -> Result<CallToolResult, ErrorData> {
    Err(ErrorData::invalid_params(D2A_EGRESS_DENIED_MARKER, None))
}

#[cfg(all(test, feature = "licensing"))]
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
    fn injected_revoked_file_reaches_the_server_write_gate() {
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
        assert!(server.ensure_license_allows_write().is_err());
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
    use super::{GrimodexServer, D2A_EGRESS_DENIED_MARKER, PROFILE_TOOL_LEDGER};
    use crate::profile_gate::ProfilePaths;
    use rmcp::model::{
        ClientJsonRpcMessage, ClientRequest, ErrorCode, Implementation, InitializeRequestParams,
        RequestId,
    };
    use rmcp::service::RequestContext;
    use rmcp::transport::async_rw::AsyncRwTransport;
    use rmcp::ServerHandler;
    use std::collections::HashSet;

    fn fixture_server() -> GrimodexServer {
        GrimodexServer::new(
            rusqlite::Connection::open_in_memory().expect("open in-memory DB"),
            "project-test".to_string(),
            false,
            true,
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

    #[tokio::test]
    async fn every_routed_tool_is_denied_before_handler_dispatch() {
        assert_every_routed_tool_is_denied(fixture_server()).await;
    }

    #[tokio::test]
    async fn profile_gate_keeps_every_routed_tool_denied_for_open_and_closed_profiles() {
        for restricted in [false, true] {
            let user_data =
                std::env::temp_dir().join(format!("grimodex-mcp-routes-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir(&user_data).expect("create profile test directory");
            let state_file = user_data.join("profile-egress.json");
            let state = serde_json::json!({
                "schemaVersion": 2,
                "profileId": "profile",
                "callerEpoch": 1,
                "restricted": restricted,
            });
            std::fs::write(&state_file, state.to_string()).expect("write profile state");
            let lock_path = grimodex_db::profile_lease::lock_path(&user_data);
            let server = fixture_server().with_profile_paths(Some(ProfilePaths {
                state_file,
                user_data,
            }));
            assert_every_routed_tool_is_denied(server).await;
            assert!(lock_path.is_file(), "tool calls must attempt profile admission");
        }
    }

    async fn assert_every_routed_tool_is_denied(server: GrimodexServer) {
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

        let payload = serde_json::json!({
            "scene_id": "scene-with-a-large-body",
            "title": "scene-title-".repeat(100_000),
            "chat_message": "chat-content-".repeat(100_000),
        });
        let peer = running.peer().clone();
        for (id, name) in PROFILE_TOOL_LEDGER.iter().enumerate() {
            let request = rmcp::model::CallToolRequestParams::new(*name)
                .with_arguments(payload.as_object().expect("object payload").clone());
            let context = RequestContext::new(RequestId::Number(id as i64 + 2), peer.clone());
            let error = running
                .service()
                .call_tool(request, context)
                .await
                .expect_err("tool call must be stopped");
            assert_eq!(error.code, ErrorCode::INVALID_PARAMS);
            assert_eq!(error.message.as_ref(), D2A_EGRESS_DENIED_MARKER);
            assert!(error.data.is_none());
            assert!(!error.message.contains("scene-title-"));
            assert!(!error.message.contains("chat-content-"));
        }
        running.cancel().await.expect("close test server");
    }

    #[test]
    fn tool_inventory_matches_every_router_tool_exactly() {
        let ledger_names: HashSet<&str> = PROFILE_TOOL_LEDGER.iter().copied().collect();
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
            "every generated router tool must have an explicit egress disposition"
        );
        assert!(ledger_names.contains("select_project"));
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
